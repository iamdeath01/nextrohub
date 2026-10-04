//! Cumulative camera displacement survives dropped/replaced state packets.
//! New epochs discard abandoned motion across blur/reconnect; older epochs
//! cannot rewind the camera. This never carries button or keyboard state.
#[derive(Default)]
pub struct CameraMotion {
    epoch: Option<u32>,
    x: f64,
    y: f64,
}

impl CameraMotion {
    pub fn consume(&mut self, epoch: u32, x: f64, y: f64) -> Option<(i32, i32)> {
        if !x.is_finite() || !y.is_finite() || x.abs() > 1e12 || y.abs() > 1e12 {
            return None;
        }
        if self.epoch != Some(epoch) {
            if self.epoch.is_some_and(|old| epoch.wrapping_sub(old) as i32 <= 0) {
                return None;
            }
            self.epoch = Some(epoch);
            self.x = 0.0;
            self.y = 0.0;
        }
        let dx = x - self.x;
        let dy = y - self.y;
        self.x = x;
        self.y = y;
        // Corrupt/ancient displacement is absorbed, never replayed as a spin.
        if dx.abs() > 32_000.0 || dy.abs() > 32_000.0 { return None; }
        Some((dx.round() as i32, dy.round() as i32))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packet_loss_and_replacement_preserve_distance() {
        let mut c = CameraMotion::default();
        assert_eq!(c.consume(0, 10.0, -2.0), Some((10,-2)));
        // Packet totals 20 and 30 were dropped; latest total recovers them.
        assert_eq!(c.consume(0, 40.0, -8.0), Some((30,-6)));
        assert_eq!(c.consume(0, 40.0, -8.0), Some((0,0)));
    }
    #[test]
    fn blur_epoch_discards_abandoned_counts_and_late_packets() {
        let mut c = CameraMotion::default();
        c.consume(4, 100.0, 0.0);
        assert_eq!(c.consume(5, 7.0, 0.0), Some((7,0)));
        assert_eq!(c.consume(4, 120.0, 0.0), None);
        assert_eq!(c.consume(5, 9.0, 0.0), Some((2,0)));
    }
    #[test]
    fn malformed_and_excessive_motion_cannot_spin_the_camera() {
        let mut c = CameraMotion::default();
        assert_eq!(c.consume(0, f64::NAN, 0.0), None);
        assert_eq!(c.consume(0, 100_000.0, 0.0), None);
        assert_eq!(c.consume(0, 100_003.0, 0.0), Some((3,0)));
    }
}
