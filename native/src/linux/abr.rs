//! Bitrate adaptable. Baja rápido cuando la red se congestiona y sube despacio cuando se recupera.

use std::time::{Duration, Instant};

pub const MIN_KBPS: u32 = 1_500;
const START_KBPS: u32 = 8_000;

/// Lo que informa la app de quien mira, dos veces por segundo.
#[derive(Clone, Copy, Debug)]
pub struct Report {
    /// Proporción de paquetes perdidos desde el informe anterior (0 a 1).
    pub loss: f64,
    pub rtt_ms: f64,
}

pub struct Abr {
    kbps: f64,
    max: f64,
    rtt_floor: f64,
    rtt: f64,
    last_down: Option<Instant>,
    last_up: Instant,
}

impl Abr {
    pub fn new(max: u32, now: Instant) -> Self {
        let max = max.max(MIN_KBPS) as f64;
        Abr { kbps: max.min(START_KBPS as f64), max, rtt_floor: f64::MAX, rtt: 0.0, last_down: None, last_up: now }
    }
    pub fn kbps(&self) -> u32 {
        self.kbps as u32
    }
    pub fn set_max(&mut self, max: u32) {
        self.max = max.max(MIN_KBPS) as f64;
        self.kbps = self.kbps.min(self.max);
    }

    pub fn report(&mut self, r: Report, now: Instant) {
        if !(r.loss.is_finite() && r.rtt_ms.is_finite()) || r.rtt_ms < 0.0 {
            return;
        }
        let loss = r.loss.clamp(0.0, 1.0);
        self.rtt = if self.rtt == 0.0 { r.rtt_ms } else { self.rtt * 0.7 + r.rtt_ms * 0.3 };
        // El mínimo sube muy lentamente, por si la ruta cambia a una más larga.
        self.rtt_floor = (self.rtt_floor * 1.002).min(r.rtt_ms.max(1.0));
        // La demora extra delata colas llenas en algún router antes de que se pierdan paquetes.
        let queued = self.rtt - self.rtt_floor > 40.0 + self.rtt_floor * 0.5;

        let since_down = self.last_down.map_or(Duration::MAX, |t| now.saturating_duration_since(t));
        if (loss > 0.04 || queued) && since_down > Duration::from_millis(900) {
            self.kbps = (self.kbps * if loss > 0.15 { 0.6 } else { 0.8 }).max(MIN_KBPS as f64);
            self.last_down = Some(now);
        } else if loss < 0.01
            && !queued
            && since_down > Duration::from_secs(4)
            && now.saturating_duration_since(self.last_up) >= Duration::from_secs(2)
        {
            self.kbps = (self.kbps * 1.15).min(self.max);
            self.last_up = now;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(abr: &mut Abr, from: Instant, secs: u64, r: Report) -> Instant {
        (0..secs * 2).fold(from, |t, _| {
            abr.report(r, t);
            t + Duration::from_millis(500)
        })
    }

    #[test]
    fn sube_baja_y_respeta_los_limites() {
        let t = Instant::now();
        let mut abr = Abr::new(20_000, t);
        assert_eq!(abr.kbps(), 8_000);
        let good = Report { loss: 0.0, rtt_ms: 20.0 };
        let t = run(&mut abr, t, 30, good);
        assert_eq!(abr.kbps(), 20_000, "con buena red llega al máximo");
        let t = run(&mut abr, t, 3, Report { loss: 0.1, rtt_ms: 20.0 });
        assert!(abr.kbps() < 13_000, "baja en segundos: {}", abr.kbps());
        let t = run(&mut abr, t, 60, Report { loss: 0.5, rtt_ms: 20.0 });
        assert_eq!(abr.kbps(), MIN_KBPS);
        run(&mut abr, t, 60, good);
        assert_eq!(abr.kbps(), 20_000, "se recupera");
    }

    #[test]
    fn reacciona_a_la_demora_antes_que_a_la_perdida() {
        let t = Instant::now();
        let mut abr = Abr::new(20_000, t);
        let t = run(&mut abr, t, 30, Report { loss: 0.0, rtt_ms: 20.0 });
        run(&mut abr, t, 5, Report { loss: 0.0, rtt_ms: 180.0 });
        assert!(abr.kbps() < 12_000);
    }

    #[test]
    fn ignora_datos_absurdos() {
        let t = Instant::now();
        let mut abr = Abr::new(20_000, t);
        for r in [Report { loss: f64::NAN, rtt_ms: 1.0 }, Report { loss: 0.0, rtt_ms: -5.0 }, Report { loss: 0.5, rtt_ms: f64::INFINITY }] {
            abr.report(r, t);
        }
        assert_eq!(abr.kbps(), 8_000);
    }
}
