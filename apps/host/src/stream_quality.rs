use serde::Serialize;
use serde_json::Value;
use std::time::{Duration, Instant};

const AUTO_HEALTHY_SAMPLES_TO_RAISE: u32 = 8;
const CLEAR_HEALTHY_SAMPLES_TO_RAISE: u32 = 4;
const MIN_CHANGE_INTERVAL: Duration = Duration::from_secs(10);
const POST_CONGESTION_COOLDOWN: Duration = Duration::from_secs(30);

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
            sample_ms: bounded_integer(object.get("sampleMs"), 1, 60_000),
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
            if next < self.bitrate_mbps && self.change_is_allowed(now) {
                self.bitrate_mbps = next;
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
            return self.action("standardBaseline", adaptive, Some(cap));
        }

        let healthy = self.is_healthy(feedback, rtt_worsened, buffer_excess);
        if !healthy {
            self.healthy_samples = 0;
            return self.action("waitingForHealthySamples", adaptive, None);
        }

        if self.congestion_until.is_some_and(|until| now < until) {
            self.healthy_samples = 0;
            return self.action("congestionCooldown", adaptive, None);
        }

        let (samples_to_raise, bitrate_step) = match feedback.preference {
            QualityPreference::Auto => (AUTO_HEALTHY_SAMPLES_TO_RAISE, 1),
            QualityPreference::Standard => (AUTO_HEALTHY_SAMPLES_TO_RAISE, 1),
            QualityPreference::Clear => (CLEAR_HEALTHY_SAMPLES_TO_RAISE, 2),
        };
        self.healthy_samples = self.healthy_samples.saturating_add(1);
        if self.healthy_samples < samples_to_raise {
            return self.action("buildingHealthySamples", adaptive, None);
        }
        if self.bitrate_mbps >= cap {
            return self.action("atQualityCap", adaptive, None);
        }
        if !self.change_is_allowed(now) {
            return self.action("rateChangeCooldown", adaptive, None);
        }

        let next = (self.bitrate_mbps + bitrate_step).min(cap);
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

    fn is_healthy(
        &self,
        feedback: &StreamFeedback,
        rtt_worsened: bool,
        buffer_excess: Option<f64>,
    ) -> bool {
        // Require the browser's sample window and at least one actual network
        // health measurement. receivedMbps alone reports delivery, not spare
        // capacity, and therefore cannot authorize an increase.
        if !feedback.sample_ms.is_some_and(|sample| sample <= 5_000) {
            return false;
        }
        // Require actual, recent delivery before treating a healthy RTT or
        // jitter sample as evidence that the stream can sustain more bitrate.
        // A stalled receiver can still report stable transport measurements.
        if !feedback.received_mbps.is_some_and(|rate| rate >= 0.2) {
            return false;
        }
        if feedback.decode_ms.is_some_and(|decode| decode > 12.0)
            || feedback.dropped_frames.is_some_and(|dropped| dropped > 0)
            || feedback.packet_loss_pct.is_some_and(|loss| loss > 1.0)
            || feedback.jitter_ms.is_some_and(|jitter| jitter > 20.0)
            || rtt_worsened
            || buffer_excess.is_some_and(|excess| excess > 40.0)
        {
            return false;
        }
        feedback.packet_loss_pct.is_some()
            || feedback.jitter_ms.is_some()
            || feedback.rtt_ms.is_some()
            || buffer_excess.is_some()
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
    fn clear_rises_faster_than_auto_only_after_four_healthy_samples() {
        let start = Instant::now();
        let mut controller = QualityController::new(5, 2, 9);
        let clear = feedback(
            QualityPreference::Clear,
            Some(0.0),
            Some(8.0),
            Some(45.0),
            Some(2000),
        );
        for index in 0..4 {
            let action = controller.observe(Some(&clear), start + Duration::from_secs(index * 2));
            if index < 3 {
                assert_eq!(action.bitrate_change, None);
            }
        }
        assert_eq!(controller.bitrate_mbps(), 7);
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
}
