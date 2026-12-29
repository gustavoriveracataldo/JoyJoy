//! Suma de varias fuentes que llegan a su propio ritmo.

use super::BLOCK;
use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::time::{Duration, Instant};

const PERIOD: Duration = Duration::from_millis(10);
/// Colchón inicial de cada fuente. Crece si a esa fuente le falta sonido a tiempo.
const CUSHION: usize = 3 * BLOCK;
const MAX_CUSHION: usize = 8 * BLOCK;

struct Voice {
    queue: VecDeque<[f32; 2]>,
    cushion: usize,
    playing: bool,
    /// Bloques transcurridos desde que se quedó sin sonido.
    silent: u32,
    /// Promedio de la cola, para notar si su reloj va más rápido o más lento que el nuestro.
    level: f32,
}

impl Voice {
    fn new() -> Self {
        Voice { queue: VecDeque::new(), cushion: CUSHION, playing: false, silent: u32::MAX, level: 0.0 }
    }

    fn push(&mut self, samples: &[f32]) {
        // Volvió enseguida: no era una pausa, sino que llegó tarde.
        if !self.playing && self.silent < 20 {
            self.cushion = (self.cushion + BLOCK).min(MAX_CUSHION);
            self.silent = u32::MAX;
        }
        self.queue.extend(samples.as_chunks::<2>().0);
        // Tras un atasco se salta lo atrasado, para no quedar con retraso.
        if self.queue.len() > self.cushion + 8 * BLOCK {
            self.queue.drain(..self.queue.len() - self.cushion);
        }
    }

    fn add_to(&mut self, out: &mut [f32; 2 * BLOCK]) {
        if !self.playing {
            if self.queue.len() < self.cushion {
                self.silent = self.silent.saturating_add(1);
                return;
            }
            self.playing = true;
            self.level = self.queue.len() as f32;
        }
        self.level += (self.queue.len() as f32 - self.level) * 0.02;
        let drift = self.level - self.cushion as f32;
        // Un cuadro de más o de menos por bloque corrige la diferencia sin que se note.
        let take = if drift > BLOCK as f32 { BLOCK + 1 } else if drift < 0.0 { BLOCK - 1 } else { BLOCK };
        if self.queue.len() < take {
            for (o, s) in out.as_chunks_mut::<2>().0.iter_mut().zip(self.queue.drain(..)) {
                o[0] += s[0];
                o[1] += s[1];
            }
            self.playing = false;
            self.silent = 0;
            return;
        }
        let step = (take - 1) as f32 / (BLOCK - 1) as f32;
        for (i, o) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let at = i as f32 * step;
            let (a, t) = (self.queue[at as usize], at.fract());
            let b = self.queue[(at as usize + 1).min(take - 1)];
            o[0] += a[0] + (b[0] - a[0]) * t;
            o[1] += a[1] + (b[1] - a[1]) * t;
        }
        self.queue.drain(..take);
    }
}

pub struct Mixer<K> {
    voices: HashMap<K, Voice>,
    next: Instant,
}

impl<K: Hash + Eq + Copy> Mixer<K> {
    pub fn new() -> Self {
        Mixer { voices: HashMap::new(), next: Instant::now() }
    }
    pub fn push(&mut self, source: K, samples: &[f32]) {
        self.voices.entry(source).or_insert_with(Voice::new).push(samples);
    }
    pub fn remove(&mut self, source: K) {
        self.voices.remove(&source);
    }
    /// Entrega los bloques que ya tocan.
    pub fn tick(&mut self, out: &mut dyn FnMut(&[f32])) {
        let now = Instant::now();
        // Si el PC estuvo suspendido no se recupera lo perdido.
        if now > self.next + 20 * PERIOD {
            self.next = now;
        }
        while self.next <= now {
            self.next += PERIOD;
            out(&self.block());
        }
    }
    fn block(&mut self) -> [f32; 2 * BLOCK] {
        let mut block = [0.0; 2 * BLOCK];
        self.voices.values_mut().for_each(|v| v.add_to(&mut block));
        block.map(|s| s.clamp(-1.0, 1.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Onda continua de `hz`, desde el cuadro `from`.
    fn wave(hz: f32, from: usize, frames: usize) -> Vec<f32> {
        (from..from + frames).flat_map(|i| [(i as f32 * hz * std::f32::consts::TAU / 48_000.0).sin() * 0.3; 2]).collect()
    }
    /// Mayor salto entre muestras seguidas: delata los cortes.
    fn jump(sound: &[f32]) -> f32 {
        sound.chunks_exact(2).map(|f| f[0]).collect::<Vec<_>>().windows(2).map(|w| (w[1] - w[0]).abs()).fold(0.0, f32::max)
    }

    #[test]
    fn suma_las_fuentes_y_quita_la_que_se_silencia() {
        let mut m = Mixer::new();
        for _ in 0..4 {
            m.push('a', &[0.25; 2 * BLOCK]);
            m.push('b', &[0.5; 2 * BLOCK]);
        }
        assert!(m.block().iter().all(|s| (s - 0.75).abs() < 1e-6));
        m.push('b', &[0.9; 2 * BLOCK]);
        m.remove('b');
        assert!(m.block().iter().all(|s| (s - 0.25).abs() < 1e-6));
        assert!(Mixer::<char>::new().block().iter().all(|s| *s == 0.0));
    }

    #[test]
    fn un_reloj_distinto_no_produce_cortes() {
        // 0,1 % más rápido y más lento, durante un minuto y en trozos de 1024 cuadros.
        for rate in [1.001, 0.999] {
            let (mut m, mut sent, mut heard) = (Mixer::new(), 0, vec![]);
            for i in 0..6000 {
                while (sent as f64) < i as f64 * 480.0 * rate + 1024.0 {
                    m.push((), &wave(200.0, sent, 1024));
                    sent += 1024;
                }
                heard.extend(m.block());
            }
            // Se descarta el arranque, mientras encuentra su colchón.
            let steady = &heard[heard.len() / 4..];
            assert!(jump(steady) < 0.02, "corte de {} con ritmo {rate}", jump(steady));
            assert!(m.voices[&()].queue.len() < 12 * BLOCK);
        }
    }

    #[test]
    fn un_atasco_no_deja_retraso() {
        let mut m = Mixer::new();
        m.push((), &vec![0.1; 2 * 48_000]);
        assert!(m.voices[&()].queue.len() <= CUSHION);
    }
}
