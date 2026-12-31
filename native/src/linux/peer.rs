//! Conexión WebRTC con un amigo: video, audio y tres canales de datos.
//!
//! - `pad`: estado de los mandos. Sin reenvíos ni orden; solo importa lo último.
//! - `input`: teclado y mouse. Fiable y ordenado.
//! - `ctl`: enchufar mandos, vibración, avisos y estadísticas de red.

use super::abr::{Abr, Report};
use super::codec::Codec;
use super::stream::{Stream, Viewer};
use crate::input::{Active, Guest, Perms, Shared, TICK};
use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast::error::RecvError, mpsc};
use tokio::task::JoinHandle;
use webrtc::api::APIBuilder;
use webrtc::api::interceptor_registry::{configure_nack, configure_rtcp_reports};
use webrtc::api::media_engine::{MIME_TYPE_OPUS, MediaEngine};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::data_channel::RTCDataChannel;
use webrtc::data_channel::data_channel_init::RTCDataChannelInit;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState as PcState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtcp::payload_feedbacks::{full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication};
use webrtc::rtp::extension::{HeaderExtension, playout_delay_extension::PlayoutDelayExtension};
use webrtc::rtp::{header::Header, packet::Packet};
use webrtc::rtp_transceiver::rtp_codec::{RTCRtpCodecCapability, RTCRtpCodecParameters, RTCRtpHeaderExtensionCapability, RTPCodecType};
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;
use webrtc::track::track_local::track_local_static_rtp::TrackLocalStaticRTP;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
pub enum Event {
    Signal(String, Value),
    Connected(String),
    Closed(String),
    Slots(String),
    Active(String, Active),
}
pub type Events = mpsc::UnboundedSender<Event>;

#[derive(Clone, Debug, Deserialize)]
pub struct IceServer {
    urls: Vec<String>,
    #[serde(default)]
    username: String,
    #[serde(default)]
    credential: String,
}

/// Quién se conecta y qué puede hacer.
pub struct Who {
    pub identity: String,
    pub name: String,
    pub perms: Perms,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename = "stats")]
struct Stats {
    loss: f64,
    rtt: f64,
}

pub struct Peer {
    pub codec: Codec,
    pc: Arc<RTCPeerConnection>,
    guest: Arc<Mutex<Guest>>,
    audio_on: Arc<AtomicBool>,
    abr: Arc<Mutex<Abr>>,
    connected: Arc<AtomicBool>,
    tasks: Vec<JoinHandle<()>>,
    /// Candidatos que llegaron antes que la respuesta SDP.
    early: Vec<RTCIceCandidateInit>,
    answered: bool,
}

fn audio_codec() -> RTCRtpCodecCapability {
    RTCRtpCodecCapability {
        mime_type: MIME_TYPE_OPUS.into(),
        clock_rate: 48_000,
        channels: 2,
        sdp_fmtp_line: "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1".into(),
        ..Default::default()
    }
}

async fn connection(ice: Vec<IceServer>, video: Codec) -> Result<Arc<RTCPeerConnection>> {
    let mut media = MediaEngine::default();
    for (capability, payload_type, kind) in [(video.capability(), video.payload_type(), RTPCodecType::Video), (audio_codec(), 111, RTPCodecType::Audio)] {
        media.register_codec(RTCRtpCodecParameters { capability, payload_type, ..Default::default() }, kind)?;
    }
    let playout = RTCRtpHeaderExtensionCapability { uri: HeaderExtension::PlayoutDelay(PlayoutDelayExtension::new(0, 0)).uri().into_owned() };
    media.register_header_extension(playout, RTPCodecType::Video, None)?;
    let registry = configure_rtcp_reports(configure_nack(Registry::new(), &mut media));

    let mut settings = SettingEngine::default();
    settings.set_ice_timeouts(Some(Duration::from_secs(4)), Some(Duration::from_secs(10)), Some(Duration::from_secs(1)));
    let api = APIBuilder::new().with_media_engine(media).with_interceptor_registry(registry).with_setting_engine(settings).build();
    let ice_servers = ice.into_iter().map(|s| RTCIceServer { urls: s.urls, username: s.username, credential: s.credential }).collect();
    // Para probar el repetidor: en la misma red siempre gana el camino directo.
    let only_relay = std::env::var_os("JOYJOY_ONLY_RELAY").is_some();
    let ice_transport_policy = if only_relay { RTCIceTransportPolicy::Relay } else { RTCIceTransportPolicy::All };
    Ok(Arc::new(api.new_peer_connection(RTCConfiguration { ice_servers, ice_transport_policy, ..Default::default() }).await?))
}

impl Peer {
    pub async fn open(
        id: String,
        who: Who,
        ice: Vec<IceServer>,
        codec: Codec,
        stream: Arc<Stream>,
        max_kbps: u32,
        shared: Shared,
        events: Events,
    ) -> Result<Self> {
        let Who { identity, name, perms } = who;
        let pc = connection(ice, codec).await?;
        // En grupos distintos a propósito: así el navegador no retrasa el video para sincronizarlo con el audio.
        let video = Arc::new(TrackLocalStaticRTP::new(codec.capability(), "video".into(), "joyjoy-video".into()));
        let audio = Arc::new(TrackLocalStaticSample::new(audio_codec(), "audio".into(), "joyjoy-audio".into()));
        let video_sender = pc.add_track(video.clone() as Arc<dyn TrackLocal + Send + Sync>).await?;
        let audio_sender = pc.add_track(audio.clone() as Arc<dyn TrackLocal + Send + Sync>).await?;

        let reliable = || Some(RTCDataChannelInit { ordered: Some(true), ..Default::default() });
        let lossy = Some(RTCDataChannelInit { ordered: Some(false), max_retransmits: Some(0), ..Default::default() });
        let pad = pc.create_data_channel("pad", lossy).await?;
        let input = pc.create_data_channel("input", reliable()).await?;
        let ctl = pc.create_data_channel("ctl", reliable()).await?;

        let (out_tx, out_rx) = mpsc::unbounded_channel::<String>();
        let guest = Arc::new(Mutex::new(Guest::new(&identity, &name, perms, shared, Arc::new(move |m| drop(out_tx.send(m))))));
        let abr = Arc::new(Mutex::new(Abr::new(max_kbps, Instant::now())));
        let connected = Arc::new(AtomicBool::new(false));
        let audio_on = Arc::new(AtomicBool::new(perms.audio));

        pad.on_message({
            let guest = guest.clone();
            Box::new(move |m: DataChannelMessage| {
                guest.lock().unwrap().on_pad(&m.data);
                Box::pin(async {})
            })
        });
        input.on_message({
            let guest = guest.clone();
            Box::new(move |m: DataChannelMessage| {
                if let Ok(text) = std::str::from_utf8(&m.data) {
                    guest.lock().unwrap().on_input(text);
                }
                Box::pin(async {})
            })
        });
        ctl.on_message({
            let (guest, abr, events, id) = (guest.clone(), abr.clone(), events.clone(), id.clone());
            Box::new(move |m: DataChannelMessage| {
                if let Ok(text) = std::str::from_utf8(&m.data) {
                    if let Ok(s) = serde_json::from_str::<Stats>(text) {
                        abr.lock().unwrap().report(Report { loss: s.loss, rtt_ms: s.rtt }, Instant::now());
                    } else if guest.lock().unwrap().on_ctl(text) {
                        let _ = events.send(Event::Slots(id.clone()));
                    }
                }
                Box::pin(async {})
            })
        });

        pc.on_ice_candidate({
            let (events, id) = (events.clone(), id.clone());
            Box::new(move |c| {
                if let Some(init) = c.and_then(|c| c.to_json().ok()) {
                    let _ = events.send(Event::Signal(id.clone(), json!({ "candidate": init })));
                }
                Box::pin(async {})
            })
        });
        pc.on_peer_connection_state_change({
            let (events, id, connected) = (events.clone(), id.clone(), connected.clone());
            Box::new(move |state| {
                tracing::info!("{id}: {state}");
                match state {
                    PcState::Connected => {
                        connected.store(true, Ordering::Relaxed);
                        let _ = events.send(Event::Connected(id.clone()));
                    }
                    PcState::Failed | PcState::Closed => drop(events.send(Event::Closed(id.clone()))),
                    _ => {}
                }
                Box::pin(async {})
            })
        });

        let tasks = vec![
            tokio::spawn(send_ctl(ctl, out_rx)),
            tokio::spawn(send_media(connected.clone(), stream, codec, video, audio, video_sender, audio_on.clone())),
            // Hay que leer el RTCP del audio aunque no se use, o su cola se llena.
            tokio::spawn(async move { while audio_sender.read_rtcp().await.is_ok() {} }),
            tokio::spawn({
                let (connected, guest) = (connected.clone(), guest.clone());
                async move {
                    let start = Instant::now();
                    loop {
                        tokio::time::sleep(TICK).await;
                        let (moved, active) = {
                            let mut guest = guest.lock().unwrap();
                            (guest.tick(), guest.activity())
                        };
                        if moved {
                            let _ = events.send(Event::Slots(id.clone()));
                        }
                        if let Some(active) = active {
                            let _ = events.send(Event::Active(id.clone(), active));
                        }
                        if !connected.load(Ordering::Relaxed) && start.elapsed() > CONNECT_TIMEOUT {
                            let _ = events.send(Event::Closed(id));
                            return;
                        }
                    }
                }
            }),
        ];

        Ok(Peer { codec, pc, guest, audio_on, abr, connected, tasks, early: vec![], answered: false })
    }

    pub async fn offer(&self) -> Result<Value> {
        let offer = self.pc.create_offer(None).await?;
        self.pc.set_local_description(offer.clone()).await?;
        Ok(json!({ "sdp": offer }))
    }

    pub async fn on_signal(&mut self, mut data: Value) -> Result<()> {
        if let Some(sdp) = data.get_mut("sdp").map(Value::take) {
            let answer: RTCSessionDescription = serde_json::from_value(sdp).context("SDP inválido")?;
            self.pc.set_remote_description(answer).await?;
            self.answered = true;
            for c in std::mem::take(&mut self.early) {
                self.add_candidate(c).await;
            }
        } else if let Some(c) = data.get_mut("candidate").map(Value::take) {
            let c: RTCIceCandidateInit = serde_json::from_value(c).context("candidato inválido")?;
            if self.answered {
                self.add_candidate(c).await;
            } else if self.early.len() < 64 {
                self.early.push(c);
            }
        }
        Ok(())
    }

    async fn add_candidate(&self, c: RTCIceCandidateInit) {
        if let Err(e) = self.pc.add_ice_candidate(c).await {
            tracing::debug!("candidato descartado: {e}");
        }
    }

    pub fn set_perms(&self, perms: Perms) {
        self.audio_on.store(perms.audio, Ordering::Relaxed);
        self.guest.lock().unwrap().set_perms(perms);
    }
    /// Este PC ya puede crear mandos virtuales.
    pub fn retry_pads(&self) {
        self.guest.lock().unwrap().retry();
    }
    pub fn slots(&self) -> Vec<u8> {
        self.guest.lock().unwrap().slots()
    }
    pub fn set_max_kbps(&self, max: u32) {
        self.abr.lock().unwrap().set_max(max);
    }
    /// Bitrate que soporta su conexión, o `None` si todavía no está conectado.
    pub fn kbps(&self) -> Option<u32> {
        self.connected.load(Ordering::Relaxed).then(|| self.abr.lock().unwrap().kbps())
    }

    pub async fn close(self, forget: bool) {
        self.guest.lock().unwrap().close(forget);
        for task in &self.tasks {
            task.abort();
        }
        let _ = self.pc.close().await;
    }
}

async fn send_ctl(channel: Arc<RTCDataChannel>, mut rx: mpsc::UnboundedReceiver<String>) {
    let (open_tx, open_rx) = tokio::sync::oneshot::channel();
    channel.on_open(Box::new(move || {
        let _ = open_tx.send(());
        Box::pin(async {})
    }));
    if open_rx.await.is_err() {
        return;
    }
    while let Some(text) = rx.recv().await {
        if channel.send_text(text).await.is_err() {
            return;
        }
    }
}

async fn send_media(
    connected: Arc<AtomicBool>,
    stream: Arc<Stream>,
    codec: Codec,
    video: Arc<TrackLocalStaticRTP>,
    audio: Arc<TrackLocalStaticSample>,
    video_sender: Arc<RTCRtpSender>,
    audio_on: Arc<AtomicBool>,
) {
    while !connected.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mut viewer: Viewer = stream.watch(codec);
    drop(stream);
    let delay = [HeaderExtension::PlayoutDelay(PlayoutDelayExtension::new(0, 0))];
    let mut sequence = 0u16;
    let mut synced = false; // hasta recibir un fotograma clave no hay nada que se pueda mostrar
    let mut feedback = Box::pin(video_sender.read_rtcp());
    loop {
        tokio::select! {
            packets = &mut feedback => {
                let Ok((packets, _)) = packets else { return };
                if packets.iter().any(|p| p.as_any().is::<PictureLossIndication>() || p.as_any().is::<FullIntraRequest>()) {
                    viewer.request_key();
                }
                feedback = Box::pin(video_sender.read_rtcp());
            }
            frame = viewer.video.recv() => match frame {
                Ok(frame) => {
                    if !synced && !frame.key {
                        continue;
                    }
                    synced = true;
                    let last = frame.payloads.len().saturating_sub(1);
                    for (i, payload) in frame.payloads.iter().enumerate() {
                        let header = Header {
                            version: 2, marker: i == last, sequence_number: sequence, timestamp: frame.timestamp, ..Default::default()
                        };
                        sequence = sequence.wrapping_add(1);
                        let _ = video.write_rtp_with_extensions(&Packet { header, payload: payload.clone() }, &delay).await;
                        // Los cuadros grandes se reparten un poco para no desbordar el router.
                        if last > 48 && i % 24 == 23 {
                            tokio::time::sleep(Duration::from_millis(1)).await;
                        }
                    }
                }
                Err(RecvError::Lagged(_)) => {
                    synced = false;
                    viewer.request_key();
                }
                Err(RecvError::Closed) => return,
            },
            packet = viewer.audio.recv() => match packet {
                Ok(data) if audio_on.load(Ordering::Relaxed) => {
                    let duration = Duration::from_millis(super::capture::AUDIO_FRAME_MS);
                    let _ = audio.write_sample(&Sample { data, duration, ..Default::default() }).await;
                }
                Err(RecvError::Closed) => return,
                _ => {}
            },
        }
    }
}
