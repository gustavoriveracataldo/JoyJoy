//! Una sola captura para todos los espectadores, y una sola codificación por cada formato de video en uso.

use super::capture::{self, Image, Sound, Source};
use super::codec::Codec;
use super::encoder::{Encoder, Format};
use crate::audio::Muted;
use crate::input::combo;
use anyhow::{Result, anyhow};
use bytes::Bytes;
use gstreamer as gst;
use gstreamer_video::prelude::*;
use serde::Deserialize;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use webrtc::rtp::packetizer::Payloader;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub fps: u32,
    pub max_kbps: u32,
    pub max_height: u32,
    /// Formato preferido. A quien no pueda recibirlo se le envía H.264.
    pub codec: Codec,
    /// Botones que abren la pantalla de puestos (ver `input::combo`).
    pub combo: u32,
    /// Los mandos de este PC también cambian de puesto.
    pub own_pad: bool,
    /// Compartir apenas se abre la app.
    pub auto_share: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { fps: 60, max_kbps: 20_000, max_height: 0, codec: Codec::H264, combo: combo::DEFAULT, own_pad: true, auto_share: false }
    }
}

/// Tamaño de los trozos de video: con cabeceras RTP, SRTP, TURN y UDP cabe en cualquier red habitual.
const MTU: usize = 1160;
/// Con la imagen quieta se repite el último cuadro a este ritmo, para que termine de verse nítido.
const IDLE: Duration = Duration::from_millis(100);
const KEY_INTERVAL: Duration = Duration::from_millis(300);
/// Algunos codificadores deben abrirse de nuevo para cambiar la velocidad, y eso se nota: no más seguido que esto.
const REOPEN_INTERVAL: Duration = Duration::from_secs(3);

pub struct VideoFrame {
    pub payloads: Vec<Bytes>,
    pub timestamp: u32,
    pub key: bool,
}

struct State {
    sample: Option<gst::Sample>,
    fresh: bool,
    /// Cuándo llegó la última imagen nueva.
    seen: Instant,
    /// Por formato de video.
    want_key: [bool; 3],
    viewers: [usize; 3],
    kbps: u32,
    settings: Settings,
    stop: bool,
}

struct Ctl {
    state: Mutex<State>,
    wake: Condvar,
}

impl Ctl {
    fn update(&self, f: impl FnOnce(&mut State)) {
        f(&mut self.state.lock().unwrap());
        self.wake.notify_all();
    }
}

type Video = broadcast::Sender<Arc<VideoFrame>>;
type OnError = Arc<dyn Fn(String) + Send + Sync>;

pub struct Stream {
    ctl: Arc<Ctl>,
    video: [Video; 3],
    audio: broadcast::Sender<Bytes>,
    image: Mutex<Image>,
    _sound: Option<Sound>,
    on_error: OnError,
}

/// Cuenta como espectador mientras exista. Sin espectadores no se gasta GPU codificando.
pub struct Viewer {
    ctl: Arc<Ctl>,
    codec: Codec,
    pub video: broadcast::Receiver<Arc<VideoFrame>>,
    pub audio: broadcast::Receiver<Bytes>,
}

impl Viewer {
    pub fn request_key(&self) {
        self.ctl.update(|s| s.want_key[self.codec as usize] = true);
    }
}
impl Drop for Viewer {
    fn drop(&mut self) {
        self.ctl.update(|s| s.viewers[self.codec as usize] -= 1);
    }
}

impl Stream {
    /// `on_info` recibe una descripción del video; `on_lost`, un formato que dejó de funcionar;
    /// `on_error`, el motivo si la captura se corta.
    pub fn start(
        source: Source,
        settings: Settings,
        muted: Muted,
        on_info: impl Fn(String) + Send + 'static,
        on_lost: impl Fn(Codec) + Send + 'static,
        on_error: impl Fn(String) + Send + Sync + 'static,
    ) -> Result<Self> {
        let on_error: OnError = Arc::new(on_error);
        let ctl = Arc::new(Ctl {
            state: Mutex::new(State {
                sample: None,
                fresh: false,
                seen: Instant::now(),
                want_key: [true; 3],
                viewers: [0; 3],
                kbps: settings.max_kbps.min(8_000),
                settings,
                stop: false,
            }),
            wake: Condvar::new(),
        });
        let video = [(); 3].map(|_| broadcast::channel(32).0);
        let (audio, _) = broadcast::channel(32);
        let tone = matches!(&source, Source::Test(t) if t.tone);
        let image = capture_image(&ctl, source, &on_error)?;
        let sound = capture::sound(tone, muted, {
            let audio = audio.clone();
            move |packet| drop(audio.send(packet))
        });
        // Sin sonido todavía se puede jugar: no se cancela la sesión.
        let sound = sound.inspect_err(|e| tracing::warn!("se comparte sin sonido: {e:#}")).ok();
        std::thread::Builder::new().name("codificador".into()).spawn({
            let (ctl, video, on_error) = (ctl.clone(), video.clone(), on_error.clone());
            move || {
                if let Err(e) = encode_loop(&ctl, &video, on_info, on_lost) {
                    on_error(format!("{e:#}"));
                }
            }
        })?;
        Ok(Stream { ctl, video, audio, image: Mutex::new(image), _sound: sound, on_error })
    }

    /// Cuánto lleva la pantalla sin entregar una imagen nueva.
    pub fn quiet(&self) -> Duration {
        self.ctl.state.lock().unwrap().seen.elapsed()
    }

    /// Cambia de captura sin que quienes miran lo noten.
    pub fn replace(&self, source: Source) -> Result<()> {
        let image = capture_image(&self.ctl, source, &self.on_error)?;
        *self.image.lock().unwrap() = image;
        Ok(())
    }

    pub fn watch(&self, codec: Codec) -> Viewer {
        let i = codec as usize;
        let viewer = Viewer { ctl: self.ctl.clone(), codec, video: self.video[i].subscribe(), audio: self.audio.subscribe() };
        self.ctl.update(|s| {
            s.viewers[i] += 1;
            s.want_key[i] = true;
        });
        viewer
    }

    pub fn configure(&self, settings: Settings) {
        self.ctl.update(|s| s.settings = settings);
    }

    pub fn set_kbps(&self, kbps: u32) {
        let current = self.ctl.state.lock().unwrap().kbps;
        // Cada cambio cuesta un fotograma clave: se ignoran los ajustes mínimos.
        if kbps.abs_diff(current) * 20 > current {
            tracing::debug!("bitrate: {current} -> {kbps} kbps");
            self.ctl.update(|s| s.kbps = kbps);
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.ctl.update(|s| s.stop = true);
    }
}

fn capture_image(ctl: &Arc<Ctl>, source: Source, on_error: &OnError) -> Result<Image> {
    let (ctl, on_error) = (ctl.clone(), on_error.clone());
    let on_sample = move |sample| {
        ctl.update(|s| {
            s.sample = Some(sample);
            s.fresh = true;
            s.seen = Instant::now();
        })
    };
    capture::image(source, on_sample, move |e| on_error(e))
}

/// Lo necesario para transmitir en un formato.
struct Lane {
    codec: Codec,
    encoder: Option<Encoder>,
    payloader: Box<dyn Payloader + Send + Sync>,
    /// Codificadores que se abrieron pero fallaron al usarlos.
    failed: Vec<&'static str>,
    lost: bool,
    last_key: Instant,
    opened: Instant,
}

impl Lane {
    /// Deja listo el codificador para este tamaño y velocidad. Devuelve `true` si abrió uno nuevo.
    fn prepare(&mut self, format: Format, kbps: u32) -> Result<bool> {
        if let Some(e) = self.encoder.as_mut().filter(|e| e.format == format) {
            if e.kbps() == kbps || e.set_kbps(kbps) {
                return Ok(false);
            }
            // Bajar urge más que subir: si la red no da abasto, el video se corta.
            let worth = kbps < e.kbps() * 9 / 10 || kbps > e.kbps() * 13 / 10;
            if !worth || self.opened.elapsed() < REOPEN_INTERVAL {
                return Ok(false);
            }
        }
        self.encoder = None; // libera la sesión anterior antes de abrir otra
        self.encoder = Some(Encoder::open(self.codec, format, kbps, &self.failed)?);
        self.opened = Instant::now();
        Ok(true)
    }
}

fn encode_loop(ctl: &Ctl, video: &[Video; 3], on_info: impl Fn(String), on_lost: impl Fn(Codec)) -> Result<()> {
    let start = Instant::now();
    let mut lanes = Codec::ALL.map(|codec| Lane {
        codec,
        encoder: None,
        payloader: codec.payloader(),
        failed: vec![],
        lost: false,
        last_key: start - KEY_INTERVAL,
        opened: start,
    });
    let mut due = start;
    let mut described = String::new();
    loop {
        // Espera un cuadro nuevo, un pedido de fotograma clave o el turno de repetir la imagen quieta.
        let mut state = ctl.state.lock().unwrap();
        loop {
            if state.stop {
                return Ok(());
            }
            if lanes.iter().all(|l| l.lost || state.viewers[l.codec as usize] == 0) {
                state = ctl.wake.wait(state).unwrap();
                continue;
            }
            let key_ready = lanes.iter().any(|l| {
                let i = l.codec as usize;
                state.viewers[i] > 0 && state.want_key[i] && !l.lost && l.last_key.elapsed() >= KEY_INTERVAL
            });
            if state.sample.is_some() && (state.fresh || key_ready) {
                break;
            }
            let timeout;
            (state, timeout) = ctl.wake.wait_timeout(state, IDLE).unwrap();
            if timeout.timed_out() && state.sample.is_some() {
                break;
            }
        }
        // Respeta el límite de FPS y, tras la pausa, toma el cuadro más reciente.
        let interval = Duration::from_secs(1) / state.settings.fps.max(1);
        let now = Instant::now();
        if due > now {
            drop(state);
            std::thread::sleep(due - now);
            state = ctl.state.lock().unwrap();
        }
        due = (due + interval).max(Instant::now());
        let sample = state.sample.clone().ok_or_else(|| anyhow!("sin imagen"))?;
        let mut want_key = [false; 3];
        for lane in &lanes {
            let i = lane.codec as usize;
            if state.want_key[i] && lane.last_key.elapsed() >= KEY_INTERVAL {
                want_key[i] = true;
                state.want_key[i] = false;
            }
        }
        state.fresh = false;
        let (kbps, settings, viewers) = (state.kbps, state.settings, state.viewers);
        drop(state);

        let timestamp = (start.elapsed().as_micros() * 9 / 100) as u32;
        let info = gstreamer_video::VideoInfo::from_caps(sample.caps().ok_or_else(|| anyhow!("imagen sin formato"))?)?;
        let buffer = sample.buffer().ok_or_else(|| anyhow!("imagen vacía"))?;
        let frame = gstreamer_video::VideoFrameRef::from_buffer_ref_readable(buffer, &info)?;
        let (data, stride) = (frame.plane_data(0)?, frame.plane_stride()[0] as usize);
        let format = Format::new(info.width(), info.height(), settings.max_height, settings.fps);

        for lane in &mut lanes {
            let i = lane.codec as usize;
            if viewers[i] == 0 || lane.lost {
                lane.encoder = None;
                continue;
            }
            let opened = match lane.prepare(format, kbps) {
                Ok(opened) => opened,
                // Sin H.264 no queda nada que ofrecer; sin los demás, sí.
                Err(e) if lane.codec == Codec::H264 => return Err(e),
                Err(e) => {
                    tracing::warn!("{} dejó de funcionar: {e:#}", lane.codec.label());
                    lane.lost = true;
                    on_lost(lane.codec);
                    continue;
                }
            };
            let Some(encoder) = &mut lane.encoder else { continue };
            let name = encoder.name;
            let (data, key) = match encoder.encode(data, stride, want_key[i] || opened) {
                Ok(Some(packet)) => packet,
                Ok(None) => continue,
                Err(e) => {
                    tracing::warn!("{name}: {e:#}; se probará otro codificador");
                    lane.failed.push(name);
                    lane.encoder = None;
                    continue;
                }
            };
            if key {
                lane.last_key = Instant::now();
            }
            let payloads = lane.payloader.payload(MTU, &Bytes::copy_from_slice(data)).map_err(|e| anyhow!("empaquetado: {e}"))?;
            let _ = video[i].send(Arc::new(VideoFrame { payloads, timestamp, key }));
        }

        let active: Vec<_> = lanes.iter().filter_map(|l| Some(format!("{} con {}", l.codec.label(), l.encoder.as_ref()?.device()))).collect();
        let now = format!("{}×{} a {} FPS · {}", format.out_w, format.out_h, format.fps, active.join(" y "));
        if now != described && !active.is_empty() {
            on_info(now.clone());
            described = now;
        }
    }
}
