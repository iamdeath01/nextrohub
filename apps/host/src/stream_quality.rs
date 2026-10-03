use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

const AUTO_HEALTHY_SAMPLES_TO_RAISE: u32 = 8;
const CLEAR_HEALTHY_SAMPLES_TO_RAISE: u32 = 4;
const MIN_CHANGE_INTERVAL: Duration = Duration::from_secs(10);
const POST_CONGESTION_COOLDOWN: Duration = Duration::from_secs(30);
const BUFFER_WINDOW: usize = 8;

struct QualityProbe {
    previous_mbps: u32,
    buffer_baseline_ms: f64,
    started_at: Instant,
    high_buffer_samples: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QualityPreference {
    Auto,
    Standard,
    Clear,
}

impl QualityPreference {
    fn from_str(value: &str) -> Option<Self> {
        match value {
            "auto" => Some(Self::Auto),
            "standard" => Some(Self::Standard),
            "clear" => Some(Self::Clear),
            _ => None,
        }
    }

    fn adaptive(self) -> bool {
        self != Self::Standard
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamFeedback {
    pub preference: QualityPreference,
    pub packet_loss_pct: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub rtt_ms: Option<f64>,
    pub decode_ms: Option<f64>,
    pub dropped_frames: Option<u32>,
    pub buffer_ms: Option<f64>,
    pub min_buffer_ms: Option<f64>,
    pub received_mbps: Option<f64>,
    pub sample_ms: Option<u32>,
}

impl StreamFeedback {
    /// Parse only the known, finite measurement fields and discard values that
    /// could make the encoder controller act on malformed browser input.
    /// Unknown fields (including timestamps) are intentionally ignored.
    pub fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let preference = QualityPreference::from_str(object.get("preference")?.as_str()?)?;

        Some(Self {
            preference,
            packet_loss_pct: bounded_number(object.get("packetLossPct"), 0.0, 100.0),
            jitter_ms: bounded_number(object.get("jitterMs"), 0.0, 30_000.0),
            rtt_ms: bounded_number(object.get("rttMs"), 0.0, 60_000.0),
            decode_ms: bounded_number(object.get("decodeMs"), 0.0, 1_000.0),
            dropped_frames: bounded_integer(object.get("droppedFrames"), 0, 10_000),
            buffer_ms: bounded_number(object.get("bufferMs"), 0.0, 60_000.0),
            min_buffer_ms: bounded_number(object.get("minBufferMs"), 0.0, 60_000.0),
            received_mbps: bounded_number(object.get("receivedMbps"), 0.0, 100.0),
            // RTCStats timestamps are fractional milliseconds. Accept older
            // browsers' fractional intervals as well as the rounded wire form.
            sample_ms: bounded_number(object.get("sampleMs"), 1.0, 60_000.0)
                .map(|milliseconds| milliseconds.round() as u32),
        })
    }
}

fn bounded_number(value: Option<&Value>, minimum: f64, maximum: f64) -> Option<f64> {
    let number = value?.as_f64()?;
    (number.is_finite() && (minimum..=maximum).contains(&number)).then_some(number)
}

fn bounded_integer(value: Option<&Value>, minimum: u64, maximum: u64) -> Option<u32> {
    let number = value?.as_u64()?;
    (minimum..=maximum)
        .contains(&number)
        .then_some(number as u32)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamQualityStatus {
    pub bitrate_mbps: u32,
    pub adaptive: bool,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QualityAction {
    pub status: StreamQualityStatus,
    pub bitrate_change: Option<u32>,
}

/// Stateful rate policy for one fixed-resolution stream. The encoder is only
/// asked to change rate after explicit, fresh measurements; missing data and a
/// paused receiver can never cause an increase.
pub struct QualityController {
    baseline_mbps: u32,
    minimum_mbps: u32,
    maximum_mbps: u32,
    bitrate_mbps: u32,
    preference: Option<QualityPreference>,
    healthy_samples: u32,
    last_rate_change: Option<Instant>,
    congestion_until: Option<Instant>,
    minimum_rtt_ms: Option<f64>,
    previous_buffer_excess_ms: Option<f64>,
    buffer_window: VecDeque<f64>,
    pending_probe: Option<QualityProbe>,
    disabled: bool,
}

impl QualityController {
    pub fn new(baseline_mbps: u32, minimum_mbps: u32, maximum_mbps: u32) -> Self {
        let minimum_mbps = minimum_mbps.max(1);
        let maximum_mbps = maximum_mbps.max(minimum_mbps);
        let baseline_mbps = baseline_mbps.clamp(minimum_mbps, maximum_mbps);
        Self {
            baseline_mbps,
            minimum_mbps,
            maximum_mbps,
            bitrate_mbps: baseline_mbps,
            preference: None,
            healthy_samples: 0,
            last_rate_change: None,
            congestion_until: None,
            minimum_rtt_ms: None,
            previous_buffer_excess_ms: None,
            buffer_window: VecDeque::with_capacity(BUFFER_WINDOW),
            pending_probe: None,
            disabled: false,
        }
    }

    #[cfg(test)]
    pub fn bitrate_mbps(&self) -> u32 {
        self.bitrate_mbps
    }

    pub fn waiting_status(&self) -> StreamQualityStatus {
        StreamQualityStatus {
            bitrate_mbps: self.bitrate_mbps,
            adaptive: false,
            reason: "waitingForMeasurements".into(),
        }
    }

    pub fn encoder_restart_failed(&mut self, rollback_rate_mbps: u32) -> StreamQualityStatus {
        self.bitrate_mbps = rollback_rate_mbps.clamp(self.minimum_mbps, self.maximum_mbps);
        self.preference = Some(QualityPreference::Standard);
        self.healthy_samples = 0;
        self.disabled = true;
        StreamQualityStatus {
            bitrate_mbps: self.bitrate_mbps,
            adaptive: false,
            reason: "encoderRestartFailedAdaptiveDisabled".into(),
        }
    }

    pub fn encoder_unavailable(&mut self) -> StreamQualityStatus {
        self.healthy_samples = 0;
        self.disabled = true;
        StreamQualityStatus {
            bitrate_mbps: 0,
            adaptive: false,
            reason: "encoderUnavailable".into(),
        }
    }

    pub fn observe(&mut self, feedback: Option<&StreamFeedback>, now: Instant) -> QualityAction {
        if self.disabled {
            return self.action("encoderRestartFailedAdaptiveDisabled", false, None);
        }
        let Some(feedback) = feedback else {
            self.healthy_samples = 0;
            self.previous_buffer_excess_ms = None;
            self.buffer_window.clear();
            if self.pending_probe.as_ref().is_some_and(|probe| {
                now.saturating_duration_since(probe.started_at) >= MIN_CHANGE_INTERVAL
            }) {
                if let Some(action) = self.rollback_probe(now, "waitingForMeasurements") {
                    return action;
                }
            }
            return self.action("waitingForMeasurements", false, None);
        };

        self.preference = Some(feedback.preference);
        let adaptive = feedback.preference.adaptive();
        let cap = match feedback.preference {
            QualityPreference::Standard => self.baseline_mbps,
            QualityPreference::Auto | QualityPreference::Clear => self.maximum_mbps,
        };

        let rtt_worsened = feedback.rtt_ms.is_some_and(|rtt| {
            self.minimum_rtt_ms
                .is_some_and(|baseline| rtt - baseline >= 60.0)
        });
        if let Some(rtt) = feedback.rtt_ms {
            self.minimum_rtt_ms = Some(
                self.minimum_rtt_ms
                    .map_or(rtt, |previous| previous.min(rtt)),
            );
        }

        let buffer_excess = feedback
            .buffer_ms
            .zip(feedback.min_buffer_ms)
            .filter(|(buffer, minimum)| buffer >= minimum)
            .map(|(buffer, minimum)| buffer - minimum);
        let buffer_excess_rising = buffer_excess
            .zip(self.previous_buffer_excess_ms)
            .is_some_and(|(current, previous)| current - previous >= 80.0);
        if let Some(excess) = buffer_excess {
            self.previous_buffer_excess_ms = Some(excess);
        }

        let loss_pressure = feedback.packet_loss_pct.is_some_and(|loss| loss >= 2.0);
        let jitter_pressure = feedback.jitter_ms.is_some_and(|jitter| jitter >= 30.0);
        let decoder_pressure = feedback.decode_ms.is_some_and(|decode| decode > 12.0)
            || feedback.dropped_frames.is_some_and(|dropped| dropped > 0);

        let pressure_reason = if loss_pressure {
            Some("packetLoss")
        } else if rtt_worsened {
            Some("rttIncrease")
        } else if jitter_pressure {
            Some("networkJitter")
        } else if buffer_excess_rising {
            Some("jitterBufferGrowth")
        } else if decoder_pressure {
            Some("decoderPressure")
        } else {
            None
        };

        if let Some(reason) = pressure_reason {
            self.healthy_samples = 0;
            self.buffer_window.clear();
            self.congestion_until = Some(now + POST_CONGESTION_COOLDOWN);
            let severe_network_pressure = feedback.packet_loss_pct.is_some_and(|loss| loss >= 5.0)
                || feedback.jitter_ms.is_some_and(|jitter| jitter >= 60.0)
                || feedback
                    .rtt_ms
                    .zip(self.minimum_rtt_ms)
                    .is_some_and(|(rtt, baseline)| rtt - baseline >= 120.0)
                || buffer_excess_rising;
            let decrement = if decoder_pressure && !severe_network_pressure {
                1
            } else if severe_network_pressure {
                2
            } else {
                1
            };
            let next = self
                .bitrate_mbps
                .saturating_sub(decrement)
                .max(self.minimum_mbps)
                .min(cap);
            if next < self.bitrate_mbps
                && (self.change_is_allowed(now) || self.pending_probe.is_some())
            {
                self.bitrate_mbps = next;
                self.pending_probe = None;
                self.last_rate_change = Some(now);
                return self.action(&format!("congestion_{reason}"), adaptive, Some(next));
            }
            return self.action(&format!("congestion_{reason}"), adaptive, None);
        }

        // Standard is a baseline ceiling. If the user switched down from
        // Clear, return to that ceiling in a single safe encoder restart.
        if self.bitrate_mbps > cap && self.change_is_allowed(now) {
            self.bitrate_mbps = cap;
            self.last_rate_change = Some(now);
            self.healthy_samples = 0;
            self.pending_probe = None;
            self.buffer_window.clear();
            return self.action("standardBaseline", adaptive, Some(cap));
        }

        let healthy = self.is_healthy(feedback, rtt_worsened, buffer_excess);
        if healthy {
            if self.buffer_window.len() == BUFFER_WINDOW {
                self.buffer_window.pop_front();
            }
            self.buffer_window
                .push_back(buffer_excess.expect("complete healthy buffer sample"));
        } else {
            self.buffer_window.clear();
        }
        // A trial is evaluated against its own pre-change baseline. A stable
        // AV-sync offset is not spare bandwidth evidence, but it also isn't
        // proof of congestion. Never let an unverified trial become permanent.
        if let Some(probe) = self.pending_probe.as_mut() {
            probe.high_buffer_samples =
                if buffer_excess.is_some_and(|excess| excess >= probe.buffer_baseline_ms + 40.0) {
                    probe.high_buffer_samples.saturating_add(1)
                } else {
                    0
                };
            let elapsed = now.saturating_duration_since(probe.started_at);
            let rollback =
                probe.high_buffer_samples >= 2 || (elapsed >= MIN_CHANGE_INTERVAL && !healthy);
            if rollback {
                if let Some(action) = self.rollback_probe(now, "congestion_jitterBufferGrowth") {
                    return action;
                }
            } else if elapsed < MIN_CHANGE_INTERVAL {
                self.healthy_samples = 0;
                return self.action("rateChangeCooldown", adaptive, None);
            } else {
                self.pending_probe = None;
            }
        }
        if !healthy {
            self.healthy_samples = 0;
            self.buffer_window.clear();
            return self.action("waitingForHealthySamples", adaptive, None);
        }

        let buffer_baseline = self.stable_buffer_baseline();

        if self.congestion_until.is_some_and(|until| now < until) {
            self.healthy_samples = 0;
            return self.action("congestionCooldown", adaptive, None);
        }

        let samples_to_raise = match feedback.preference {
            QualityPreference::Auto | QualityPreference::Standard => AUTO_HEALTHY_SAMPLES_TO_RAISE,
            QualityPreference::Clear => CLEAR_HEALTHY_SAMPLES_TO_RAISE,
        };
        self.healthy_samples = self.healthy_samples.saturating_add(1);
        if self.healthy_samples < samples_to_raise || buffer_baseline.is_none() {
            return self.action("buildingHealthySamples", adaptive, None);
        }
        if self.bitrate_mbps >= cap {
            return self.action("atQualityCap", adaptive, None);
        }
        if !self.change_is_allowed(now) {
            return self.action("rateChangeCooldown", adaptive, None);
        }

        let next = (self.bitrate_mbps + 1).min(cap);
        self.pending_probe = Some(QualityProbe {
            previous_mbps: self.bitrate_mbps,
            buffer_baseline_ms: buffer_baseline.expect("stable baseline checked above"),
            started_at: now,
            high_buffer_samples: 0,
        });
        self.bitrate_mbps = next;
        self.last_rate_change = Some(now);
        self.healthy_samples = 0;
        self.action("networkHealthy", adaptive, Some(next))
    }

    fn change_is_allowed(&self, now: Instant) -> bool {
        self.last_rate_change.map_or(true, |previous| {
            now.saturating_duration_since(previous) >= MIN_CHANGE_INTERVAL
        })
    }

    fn rollback_probe(&mut self, now: Instant, reason: &str) -> Option<QualityAction> {
        let probe = self.pending_probe.take()?;
        self.healthy_samples = 0;
        self.buffer_window.clear();
        self.congestion_until = Some(now + POST_CONGESTION_COOLDOWN);
        // Another congestion decision may already have reduced the rate.
        // Safety recovery is allowed to lower a rate, never to raise it.
        if self.bitrate_mbps <= probe.previous_mbps {
            return None;
        }
        self.bitrate_mbps = probe.previous_mbps;
        self.last_rate_change = Some(now);
        Some(self.action(
            reason,
            self.preference.is_some_and(|p| p.adaptive()),
            Some(self.bitrate_mbps),
        ))
    }

    fn stable_buffer_baseline(&self) -> Option<f64> {
        if self.buffer_window.len() != BUFFER_WINDOW {
            return None;
        }
        let samples: Vec<f64> = self.buffer_window.iter().copied().collect();
        let median = |values: &[f64]| {
            let mut ordered = values.to_vec();
            ordered.sort_by(f64::total_cmp);
            (ordered[ordered.len() / 2 - 1] + ordered[ordered.len() / 2]) / 2.0
        };
        let baseline = median(&samples);
        let mut ordered = samples.clone();
        ordered.sort_by(f64::total_cmp);
        // Reject gradual growth as well as noisy windows; tolerate an isolated
        // presentation outlier without treating it as persistent congestion.
        ((median(&samples[..4]) - median(&samples[4..])).abs() <= 10.0
            && ordered[5] - ordered[2] <= 40.0
            && (samples[7] - baseline).abs() <= 20.0)
            .then_some(baseline)
    }

    fn is_healthy(
        &self,
        feedback: &StreamFeedback,
        rtt_worsened: bool,
        buffer_excess: Option<f64>,
    ) -> bool {
        // An increase requires every measurement. Unsupported browser stats
        // keep the baseline rate; omitted values must never become zero.
        if !feedback
            .sample_ms
            .is_some_and(|sample| (500..=5_000).contains(&sample))
        {
            return false;
        }
        // Require actual, recent delivery before treating a healthy RTT or
        // jitter sample as evidence that the stream can sustain more bitrate.
        // A stalled receiver can still report stable transport measurements.
        if !feedback
            .received_mbps
            .is_some_and(|rate| rate.is_finite() && (0.2..=100.0).contains(&rate))
        {
            return false;
        }
        if !feedback
            .decode_ms
            .is_some_and(|decode| decode.is_finite() && (0.0..=12.0).contains(&decode))
            || feedback.dropped_frames != Some(0)
            || !feedback
                .packet_loss_pct
                .is_some_and(|loss| loss.is_finite() && (0.0..=1.0).contains(&loss))
            || !feedback
                .jitter_ms
                .is_some_and(|jitter| jitter.is_finite() && (0.0..=20.0).contains(&jitter))
            || !feedback
                .rtt_ms
                .is_some_and(|rtt| rtt.is_finite() && (0.0..=60_000.0).contains(&rtt))
            || rtt_worsened
            || !buffer_excess
                .is_some_and(|excess| excess.is_finite() && (0.0..=500.0).contains(&excess))
        {
            return false;
        }
        true
    }

    fn action(&self, reason: &str, adaptive: bool, bitrate_change: Option<u32>) -> QualityAction {
        QualityAction {
            status: StreamQualityStatus {
                bitrate_mbps: self.bitrate_mbps,
                adaptive,
                reason: reason.into(),
            },
            bitrate_change,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{QualityController, QualityPreference, StreamFeedback};
    use serde_json::json;
    use std::time::{Duration, Instant};

    fn feedback(
        preference: QualityPreference,
        loss: Option<f64>,
        jitter: Option<f64>,
        rtt: Option<f64>,
        sample_ms: Option<u32>,
    ) -> StreamFeedback {
        StreamFeedback {
            preference,
            packet_loss_pct: loss,
            jitter_ms: jitter,
            rtt_ms: rtt,
            decode_ms: Some(5.0),
            dropped_frames: Some(0),
            buffer_ms: Some(20.0),
            min_buffer_ms: Some(20.0),
            received_mbps: Some(5.0),
            sample_ms,
        }
    }

    #[test]
    fn bounded_parser_requires_known_preference_and_ignores_invalid_sparse_values() {
        let parsed = StreamFeedback::from_value(&json!({
            "preference": "auto",
            "packetLossPct": 1.25,
            "jitterMs": -4,
            "rttMs": 80,
            "receivedMbps": "fast",
            "sampleMs": 2000,
            "timestamp": "ignored"
        }))
        .unwrap();
        assert_eq!(parsed.packet_loss_pct, Some(1.25));
        assert_eq!(parsed.jitter_ms, None);
        assert_eq!(parsed.rtt_ms, Some(80.0));
        assert_eq!(parsed.received_mbps, None);
        assert!(StreamFeedback::from_value(&json!({ "preference": "unknown" })).is_none());
    }

    #[test]
    fn fractional_browser_intervals_allow_recovery_after_a_quality_reduction() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let mut browser = json!({
            "preference": "clear", "packetLossPct": 2.2, "jitterMs": 3.0,
            "rttMs": 1.0, "decodeMs": 1.2, "droppedFrames": 0,
            "bufferMs": 125.0, "minBufferMs": 15.0,
            "receivedMbps": 4.7, "sampleMs": 1999.750244140625
        });
        let bad = StreamFeedback::from_value(&browser).unwrap();
        assert_eq!(bad.sample_ms, Some(2000));
        assert_eq!(
            controller.observe(Some(&bad), start).bitrate_change,
            Some(4)
        );
        browser["packetLossPct"] = json!(0.0);
        for index in 0..8 {
            browser["sampleMs"] = json!(2000.125 + index as f64 * 0.025);
            let healthy = StreamFeedback::from_value(&browser).unwrap();
            let action =
                controller.observe(Some(&healthy), start + Duration::from_secs(31 + index * 2));
            assert_eq!(
                action.bitrate_change,
                if index == 7 { Some(5) } else { None }
            );
        }
        for invalid in [json!(0.5), json!(60000.1), json!("2000")] {
            browser["sampleMs"] = invalid;
            assert_eq!(
                StreamFeedback::from_value(&browser).unwrap().sample_ms,
                None
            );
        }
    }

    #[test]
    fn unknown_paused_or_sparse_measurement_never_raises_quality() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        for index in 0..12 {
            let now = start + Duration::from_secs(index * 2);
            let unknown = controller.observe(None, now);
            assert_eq!(unknown.bitrate_change, None);
            let sparse = feedback(QualityPreference::Clear, None, None, None, Some(2000));
            let no_health = controller.observe(Some(&sparse), now);
            assert_eq!(no_health.bitrate_change, None);
            assert_eq!(no_health.status.bitrate_mbps, 5);
        }
    }

    #[test]
    fn zero_or_missing_delivery_never_authorizes_a_quality_increase() {
        let start = Instant::now();
        for delivered_mbps in [Some(0.0), None] {
            let mut controller = QualityController::new(5, 2, 9);
            let mut apparently_healthy = feedback(
                QualityPreference::Clear,
                Some(0.0),
                Some(8.0),
                Some(45.0),
                Some(2000),
            );
            apparently_healthy.received_mbps = delivered_mbps;

            for index in 0..12 {
                let action = controller.observe(
                    Some(&apparently_healthy),
                    start + Duration::from_secs(index * 2),
                );
                assert_eq!(action.bitrate_change, None);
                assert_eq!(action.status.bitrate_mbps, 5);
            }
        }
    }

    #[test]
    fn loss_lowers_quickly_and_requires_a_long_healthy_cooldown_before_recovery() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let bad = feedback(
            QualityPreference::Clear,
            Some(2.2),
            Some(10.0),
            Some(50.0),
            Some(2000),
        );
        let down = controller.observe(Some(&bad), start);
        assert_eq!(down.bitrate_change, Some(4));

        let good = feedback(
            QualityPreference::Auto,
            Some(0.1),
            Some(8.0),
            Some(51.0),
            Some(2000),
        );
        for index in 1..=12 {
            let action = controller.observe(Some(&good), start + Duration::from_secs(index * 2));
            assert_ne!(action.bitrate_change, Some(5));
        }
        let after_cooldown = start + Duration::from_secs(31);
        for index in 0..8 {
            let action =
                controller.observe(Some(&good), after_cooldown + Duration::from_secs(index * 2));
            if index < 7 {
                assert_eq!(action.bitrate_change, None);
            }
        }
        assert_eq!(controller.bitrate_mbps(), 5);
    }

    #[test]
    fn rtt_growth_of_sixty_milliseconds_lowers_the_rate() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let baseline = feedback(
            QualityPreference::Auto,
            Some(0.0),
            Some(8.0),
            Some(40.0),
            Some(2000),
        );
        let _ = controller.observe(Some(&baseline), start);
        let slow = feedback(
            QualityPreference::Auto,
            Some(0.0),
            Some(8.0),
            Some(100.0),
            Some(2000),
        );
        let action = controller.observe(Some(&slow), start + Duration::from_secs(10));
        assert_eq!(action.status.reason, "congestion_rttIncrease");
        assert_eq!(action.bitrate_change, Some(4));
    }

    #[test]
    fn eight_healthy_samples_raise_by_one_and_standard_never_exceeds_baseline() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let good = feedback(
            QualityPreference::Auto,
            Some(0.0),
            Some(8.0),
            Some(45.0),
            Some(2000),
        );
        for index in 0..8 {
            let action = controller.observe(Some(&good), start + Duration::from_secs(index * 2));
            if index < 7 {
                assert_eq!(action.bitrate_change, None);
            }
        }
        assert_eq!(controller.bitrate_mbps(), 6);

        let standard = feedback(
            QualityPreference::Standard,
            Some(0.0),
            Some(8.0),
            Some(45.0),
            Some(2000),
        );
        let down_to_standard = controller.observe(Some(&standard), start + Duration::from_secs(26));
        assert_eq!(down_to_standard.bitrate_change, Some(5));
        assert!(!down_to_standard.status.adaptive);
    }

    #[test]
    fn clear_uses_one_mbps_trials_after_a_stable_baseline_and_four_recovery_samples() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let clear = feedback(
            QualityPreference::Clear,
            Some(0.0),
            Some(8.0),
            Some(45.0),
            Some(2000),
        );
        for index in 0..8 {
            let action = controller.observe(Some(&clear), start + Duration::from_secs(index * 2));
            if index < 7 {
                assert_eq!(action.bitrate_change, None);
            }
        }
        assert_eq!(controller.bitrate_mbps(), 6);
        for index in 0..4 {
            let action =
                controller.observe(Some(&clear), start + Duration::from_secs(24 + index * 2));
            assert_eq!(
                action.bitrate_change,
                if index == 3 { Some(7) } else { None }
            );
        }
    }

    #[test]
    fn decoder_pressure_and_buffer_spike_prevent_quality_increases() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let mut first = feedback(
            QualityPreference::Auto,
            Some(0.0),
            Some(8.0),
            Some(45.0),
            Some(2000),
        );
        first.buffer_ms = Some(20.0);
        first.min_buffer_ms = Some(10.0);
        let _ = controller.observe(Some(&first), start);
        let mut spike = first.clone();
        spike.buffer_ms = Some(110.0);
        spike.dropped_frames = Some(1);
        let lowered = controller.observe(Some(&spike), start + Duration::from_secs(2));
        assert_eq!(lowered.status.bitrate_mbps, 3);
        assert_eq!(lowered.status.reason, "congestion_jitterBufferGrowth");
        assert_eq!(lowered.bitrate_change, Some(3));
    }

    fn stable_offset_trial() -> (QualityController, StreamFeedback, Instant) {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let mut good = feedback(
            QualityPreference::Clear,
            Some(0.0),
            Some(3.0),
            Some(1.0),
            Some(2000),
        );
        good.buffer_ms = Some(220.0);
        good.min_buffer_ms = Some(20.0);
        for index in 0..8 {
            let action = controller.observe(Some(&good), start + Duration::from_secs(index * 2));
            assert_eq!(
                action.bitrate_change,
                if index == 7 { Some(6) } else { None }
            );
        }
        (controller, good, start + Duration::from_secs(14))
    }

    #[test]
    fn stable_elevated_browser_buffer_allows_only_one_mbps_trials() {
        let (mut controller, good, trial_at) = stable_offset_trial();
        assert_eq!(controller.bitrate_mbps(), 6);
        for index in 1..5 {
            assert_eq!(
                controller
                    .observe(Some(&good), trial_at + Duration::from_secs(index * 2))
                    .bitrate_change,
                None
            );
        }
        assert_eq!(controller.buffer_window.len(), 8);
    }

    #[test]
    fn sustained_buffer_growth_rolls_back_without_waiting_for_increase_cooldown() {
        let (mut controller, mut growing, trial_at) = stable_offset_trial();
        growing.buffer_ms = Some(265.0); // +45ms, below the immediate +80ms cut.
        let first = controller.observe(Some(&growing), trial_at + Duration::from_secs(2));
        assert_eq!(first.bitrate_change, None);
        let second = controller.observe(Some(&growing), trial_at + Duration::from_secs(4));
        assert_eq!(second.bitrate_change, Some(5));
        assert_eq!(second.status.reason, "congestion_jitterBufferGrowth");
        assert!(controller.pending_probe.is_none());
        assert_eq!(
            controller
                .observe(Some(&growing), trial_at + Duration::from_secs(6))
                .bitrate_change,
            None
        );
    }

    #[test]
    fn transient_buffer_outlier_does_not_trigger_rollback() {
        let (mut controller, good, trial_at) = stable_offset_trial();
        let mut outlier = good.clone();
        outlier.buffer_ms = Some(265.0);
        assert_eq!(
            controller
                .observe(Some(&outlier), trial_at + Duration::from_secs(2))
                .bitrate_change,
            None
        );
        assert_eq!(
            controller
                .observe(Some(&good), trial_at + Duration::from_secs(4))
                .bitrate_change,
            None
        );
        assert_eq!(
            controller
                .observe(Some(&outlier), trial_at + Duration::from_secs(6))
                .bitrate_change,
            None
        );
        assert_eq!(controller.bitrate_mbps(), 6);
    }

    #[test]
    fn separate_congestion_cut_cannot_be_undone_by_trial_rollback() {
        let (mut controller, good, trial_at) = stable_offset_trial();
        let mut loss = good.clone();
        loss.packet_loss_pct = Some(6.0);
        assert_eq!(
            controller
                .observe(Some(&loss), trial_at + Duration::from_secs(2))
                .bitrate_change,
            Some(4)
        );
        assert!(controller.pending_probe.is_none());
        for index in 2..8 {
            assert_eq!(
                controller
                    .observe(Some(&good), trial_at + Duration::from_secs(index * 2))
                    .bitrate_change,
                None
            );
        }
        assert_eq!(controller.bitrate_mbps(), 4);
    }

    #[test]
    fn missing_trial_measurements_revert_to_last_verified_rate() {
        let (mut controller, _, trial_at) = stable_offset_trial();
        assert_eq!(
            controller
                .observe(None, trial_at + Duration::from_secs(2))
                .bitrate_change,
            None
        );
        assert_eq!(
            controller
                .observe(None, trial_at + Duration::from_secs(10))
                .bitrate_change,
            Some(5)
        );
        assert_eq!(
            controller
                .observe(None, trial_at + Duration::from_secs(12))
                .bitrate_change,
            None
        );
    }

    #[test]
    fn every_health_metric_is_required_before_a_quality_trial() {
        let good = feedback(
            QualityPreference::Clear,
            Some(0.0),
            Some(3.0),
            Some(1.0),
            Some(2000),
        );
        let start = Instant::now();
        for missing in 0..8 {
            let mut incomplete = good.clone();
            match missing {
                0 => incomplete.packet_loss_pct = None,
                1 => incomplete.jitter_ms = None,
                2 => incomplete.rtt_ms = None,
                3 => incomplete.decode_ms = None,
                4 => incomplete.dropped_frames = None,
                5 => incomplete.buffer_ms = None,
                6 => incomplete.min_buffer_ms = None,
                _ => incomplete.sample_ms = None,
            }
            let mut controller = QualityController::new(5, 2, 9);
            for index in 0..16 {
                assert_eq!(
                    controller
                        .observe(Some(&incomplete), start + Duration::from_secs(index * 2))
                        .bitrate_change,
                    None
                );
            }
            assert_eq!(controller.bitrate_mbps(), 5);
        }
    }

    #[test]
    fn gradual_buffer_growth_is_not_a_stable_baseline() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let mut good = feedback(
            QualityPreference::Clear,
            Some(0.0),
            Some(3.0),
            Some(1.0),
            Some(2000),
        );
        for index in 0..16 {
            good.buffer_ms = Some(100.0 + index as f64 * 5.0);
            assert_eq!(
                controller
                    .observe(Some(&good), start + Duration::from_secs(index * 2))
                    .bitrate_change,
                None
            );
        }
        assert_eq!(controller.bitrate_mbps(), 5);
    }
}
