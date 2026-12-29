//! Bucle principal: habla con el servidor y administra la captura y las conexiones.

use super::capture::{Source, Test, ask_screen};
use super::pair::Saved;
use super::peer::{Event, IceServer, Peer};
use super::stream::{Settings, Stream};
use crate::audio::Muted;
use crate::input::{Perms, Shared};
use anyhow::{Context, Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::{self, Message, client::IntoClientRequest};

pub struct Options {
    pub server: String,
    pub token: String,
    pub test: Option<Test>,
    pub muted: Muted,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all_fields = "camelCase")]
enum FromServer {
    #[serde(rename = "welcome")]
    Welcome { name: String, settings: Settings },
    #[serde(rename = "settings")]
    Settings { settings: Settings },
    #[serde(rename = "share.start")]
    ShareStart { #[serde(default)] pick: bool },
    #[serde(rename = "share.stop")]
    ShareStop,
    #[serde(rename = "peer.request")]
    PeerRequest { peer_id: String, name: String, perms: Perms },
    #[serde(rename = "peer.accept")]
    PeerAccept { peer_id: String, name: String, identity: String, perms: Perms, ice_servers: Vec<IceServer> },
    #[serde(rename = "peer.perms")]
    PeerPerms { peer_id: String, perms: Perms },
    #[serde(rename = "peer.close")]
    PeerClose { peer_id: String, #[serde(default)] forget: bool },
    #[serde(rename = "signal")]
    Signal { peer_id: String, data: Value },
}

/// Sucesos internos que no vienen del servidor.
enum Internal {
    Screen(Result<(Source, Option<String>)>),
    Info(String),
    CaptureFailed(String),
    Decision(String, bool),
}

struct Engine {
    options: Options,
    settings: Settings,
    stream: Option<Arc<Stream>>,
    video: Option<String>,
    asking: Option<JoinHandle<()>>,
    peers: HashMap<String, Peer>,
    prompts: HashMap<String, JoinHandle<()>>,
    shared: Shared,
    events: mpsc::UnboundedSender<Event>,
    internal: mpsc::UnboundedSender<Internal>,
    out: Vec<Value>,
}

/// Se ejecuta hasta que se cancela, reconectando cuando haga falta.
pub async fn run(options: Options) -> Result<()> {
    let (events, mut events_rx) = mpsc::unbounded_channel();
    let (internal, mut internal_rx) = mpsc::unbounded_channel();
    let mut engine = Engine {
        options,
        settings: Settings::default(),
        stream: None,
        video: None,
        asking: None,
        peers: HashMap::new(),
        prompts: HashMap::new(),
        shared: Shared::default(),
        events,
        internal,
        out: vec![],
    };
    let mut wait = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        let result = engine.session(&mut events_rx, &mut internal_rx).await;
        engine.close_all().await;
        match result {
            Err(e) if e.downcast_ref::<Unlinked>().is_some() => return Err(e),
            Err(e) => tracing::warn!("sin conexión con el servidor: {e:#}"),
            Ok(()) => tracing::warn!("el servidor cerró la conexión"),
        }
        if started.elapsed() > Duration::from_secs(30) {
            wait = Duration::from_secs(1);
        }
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(15));
    }
}

#[derive(Debug)]
pub struct Unlinked;
impl std::fmt::Display for Unlinked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("este PC ya no está vinculado a una cuenta")
    }
}
impl std::error::Error for Unlinked {}

impl Engine {
    async fn session(&mut self, events: &mut mpsc::UnboundedReceiver<Event>, internal: &mut mpsc::UnboundedReceiver<Internal>) -> Result<()> {
        let url = self.options.server.replacen("http", "ws", 1) + "/ws/host";
        let mut request = url.into_client_request()?;
        request.headers_mut().insert("authorization", format!("Bearer {}", self.options.token).parse()?);
        let connect = tokio::time::timeout(Duration::from_secs(15), tokio_tungstenite::connect_async(request));
        let mut ws = match connect.await.context("el servidor no responde")? {
            Ok((ws, _)) => ws,
            Err(tungstenite::Error::Http(r)) if r.status() == 401 => return Err(Unlinked.into()),
            Err(e) => return Err(e.into()),
        };
        self.out.push(json!({ "t": "hello", "platform": "linux", "padProblem": crate::input::pad_problem() }));
        self.announce();
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        let mut heard = Instant::now();
        loop {
            for msg in std::mem::take(&mut self.out) {
                ws.send(Message::text(msg.to_string())).await?;
            }
            tokio::select! {
                msg = ws.next() => {
                    heard = Instant::now();
                    match msg {
                        Some(Ok(Message::Text(text))) => match serde_json::from_str(&text) {
                            Ok(msg) => self.on_server(msg).await,
                            Err(e) => tracing::warn!("mensaje no reconocido: {e}"),
                        },
                        Some(Ok(Message::Close(Some(f)))) if u16::from(f.code) == 4001 => return Err(Unlinked.into()),
                        Some(Ok(Message::Close(Some(f)))) if u16::from(f.code) == 4000 => bail!("JoyJoy se abrió otra vez en este PC"),
                        Some(Ok(Message::Close(_))) | None => return Ok(()),
                        Some(Ok(_)) => {}
                        Some(Err(e)) => return Err(e.into()),
                    }
                }
                Some(event) = events.recv() => self.on_event(event).await,
                Some(event) = internal.recv() => self.on_internal(event).await,
                _ = tick.tick() => {
                    if heard.elapsed() > Duration::from_secs(50) {
                        bail!("el servidor dejó de responder");
                    }
                    self.shared.pads.lock().unwrap().purge(Instant::now());
                    // Hay un solo codificador para todos: manda la conexión más lenta.
                    if let (Some(stream), Some(kbps)) = (&self.stream, self.peers.values().filter_map(Peer::kbps).min()) {
                        stream.set_kbps(kbps);
                    }
                }
            }
        }
    }

    fn announce(&mut self) {
        let state = if self.stream.is_some() { "on" } else if self.asking.is_some() { "starting" } else { "off" };
        self.out.push(json!({ "t": "share", "state": state, "video": self.video }));
    }
    fn share_failed(&mut self, error: String) {
        tracing::error!("no se pudo compartir: {error}");
        self.out.push(json!({ "t": "share", "state": "off", "error": error }));
    }

    async fn on_server(&mut self, msg: FromServer) {
        match msg {
            FromServer::Welcome { name, settings } => {
                tracing::info!("conectado como «{name}»");
                self.configure(settings);
            }
            FromServer::Settings { settings } => self.configure(settings),
            FromServer::ShareStart { pick } => self.share_start(pick),
            FromServer::ShareStop => {
                if let Some(task) = self.asking.take() {
                    task.abort();
                }
                self.close_all().await;
                self.stream = None;
                self.video = None;
                self.announce();
            }
            FromServer::PeerRequest { peer_id, name, perms } => {
                let (tx, id) = (self.internal.clone(), peer_id.clone());
                let prompt = tokio::spawn(async move {
                    if let Some(accept) = ask_user(&name, perms).await {
                        let _ = tx.send(Internal::Decision(id, accept));
                    }
                });
                self.prompts.insert(peer_id, prompt);
            }
            FromServer::PeerAccept { peer_id, name, identity, perms, ice_servers } => {
                self.dismiss(&peer_id);
                tracing::info!("{name} entra ({peer_id})");
                if let Err(e) = self.peer_open(&peer_id, &identity, perms, ice_servers).await {
                    tracing::error!("no se pudo conectar con {name}: {e:#}");
                    self.out.push(json!({ "t": "peer.state", "peerId": peer_id, "state": "closed" }));
                }
            }
            FromServer::PeerPerms { peer_id, perms } => {
                if let Some(peer) = self.peers.get(&peer_id) {
                    peer.set_perms(perms);
                    self.send_slots(&peer_id);
                }
            }
            FromServer::PeerClose { peer_id, forget } => {
                self.dismiss(&peer_id);
                if let Some(peer) = self.peers.remove(&peer_id) {
                    peer.close(forget).await;
                }
            }
            FromServer::Signal { peer_id, data } => {
                if let Some(peer) = self.peers.get_mut(&peer_id) {
                    if let Err(e) = peer.on_signal(data).await {
                        tracing::warn!("{peer_id}: {e:#}");
                    }
                }
            }
        }
    }

    fn configure(&mut self, settings: Settings) {
        self.settings = settings;
        self.peers.values().for_each(|p| p.set_max_kbps(settings.max_kbps));
        if let Some(stream) = &self.stream {
            stream.configure(settings);
        }
    }

    /// Con `pick` se olvida la pantalla elegida antes y el escritorio vuelve a preguntar.
    fn share_start(&mut self, pick: bool) {
        if self.asking.is_some() || self.stream.is_some() {
            return self.announce();
        }
        let (tx, test) = (self.internal.clone(), self.options.test);
        self.asking = Some(tokio::spawn(async move {
            let result = if let Some(test) = test {
                Ok((Source::Test(test), None))
            } else {
                let token = Saved::load().screen_token.filter(|_| !pick);
                ask_screen(token.as_deref()).await.map(|(screen, token)| (Source::Screen(screen), token))
            };
            let _ = tx.send(Internal::Screen(result));
        }));
        self.announce();
    }

    async fn on_internal(&mut self, event: Internal) {
        match event {
            Internal::Screen(result) => {
                // Si ya se canceló, se descarta la pantalla recién concedida.
                if self.asking.take().is_none() {
                    return;
                }
                let started = result.and_then(|(source, token)| {
                    if token.is_some() {
                        let mut saved = Saved::load();
                        saved.screen_token = token;
                        if let Err(e) = saved.save() {
                            tracing::warn!("no se guardó la elección de pantalla: {e:#}");
                        }
                    }
                    let (info, failed) = (self.internal.clone(), self.internal.clone());
                    Stream::start(
                        source,
                        self.settings,
                        self.options.muted.clone(),
                        move |v| drop(info.send(Internal::Info(v))),
                        move |e| drop(failed.send(Internal::CaptureFailed(e))),
                    )
                });
                match started {
                    Ok(stream) => {
                        self.stream = Some(Arc::new(stream));
                        self.announce();
                    }
                    Err(e) => self.share_failed(format!("{e:#}")),
                }
            }
            Internal::Info(video) => {
                tracing::info!("video: {video}");
                self.video = Some(video);
                self.announce();
            }
            Internal::CaptureFailed(error) => {
                if self.stream.take().is_some() {
                    self.close_all().await;
                    self.video = None;
                    self.share_failed(error);
                }
            }
            Internal::Decision(peer_id, accept) => {
                self.prompts.remove(&peer_id);
                self.out.push(json!({ "t": "decide", "peerId": peer_id, "accept": accept }));
            }
        }
    }

    async fn peer_open(&mut self, id: &str, identity: &str, perms: Perms, ice: Vec<IceServer>) -> Result<()> {
        let stream = self.stream.clone().ok_or_else(|| anyhow!("no se está compartiendo"))?;
        let peer =
            Peer::open(id.into(), identity, perms, ice, stream, self.settings.max_kbps, self.shared.clone(), self.events.clone()).await?;
        let offer = peer.offer().await?;
        self.out.push(json!({ "t": "signal", "peerId": id, "data": offer }));
        self.peers.insert(id.into(), peer);
        Ok(())
    }

    async fn on_event(&mut self, event: Event) {
        match event {
            Event::Signal(id, data) => self.out.push(json!({ "t": "signal", "peerId": id, "data": data })),
            Event::Slots(id) => self.send_slots(&id),
            Event::Connected(id) => {
                let slots = self.peers.get(&id).map(Peer::slots);
                self.out.push(json!({ "t": "peer.state", "peerId": id, "state": "connected", "slots": slots }));
            }
            Event::Closed(id) => {
                if let Some(peer) = self.peers.remove(&id) {
                    peer.close(false).await;
                    self.out.push(json!({ "t": "peer.state", "peerId": id, "state": "closed" }));
                }
            }
        }
    }

    fn send_slots(&mut self, id: &str) {
        if let Some(peer) = self.peers.get(id) {
            self.out.push(json!({ "t": "peer.state", "peerId": id, "state": "slots", "slots": peer.slots() }));
        }
    }
    fn dismiss(&mut self, peer_id: &str) {
        if let Some(prompt) = self.prompts.remove(peer_id) {
            prompt.abort();
        }
    }
    async fn close_all(&mut self) {
        self.prompts.drain().for_each(|(_, p)| p.abort());
        for (_, peer) in self.peers.drain() {
            peer.close(false).await;
        }
        self.out.clear();
    }
}

/// Lo que podrá hacer alguien, en palabras.
fn describe(perms: Perms) -> String {
    let mut can = vec!["ver tu pantalla"];
    for (allowed, text) in [
        (perms.audio, "escuchar el sonido"),
        (perms.gamepad, "usar un mando"),
        (perms.keyboard, "escribir con tu teclado"),
        (perms.mouse, "mover tu mouse"),
    ] {
        if allowed {
            can.push(text);
        }
    }
    let last = can.pop().unwrap_or_default();
    if can.is_empty() { format!("Podrá {last}.") } else { format!("Podrá {} y {last}.", can.join(", ")) }
}

/// Notificación del escritorio con botones, para aceptar sin salir del juego.
async fn ask_user(name: &str, perms: Perms) -> Option<bool> {
    let safe = name.replace('&', "&amp;").replace('<', "&lt;");
    let output = tokio::process::Command::new("notify-send")
        .args(["--app-name=JoyJoy", "--icon=input-gaming", "--urgency=critical", "--expire-time=60000", "--wait"])
        .args(["--action=accept=Aceptar", "--action=reject=Rechazar", "--"])
        .arg(format!("{safe} quiere conectarse a tu PC"))
        .arg(describe(perms))
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    match String::from_utf8_lossy(&output.stdout).trim() {
        "accept" => Some(true),
        "reject" => Some(false),
        _ => None, // se cerró sin responder: queda pendiente en la app
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn la_notificacion_dice_lo_que_se_concede() {
        assert_eq!(describe(Perms::default()), "Podrá ver tu pantalla.");
        let all = Perms { audio: true, gamepad: true, keyboard: true, mouse: true };
        assert_eq!(describe(all), "Podrá ver tu pantalla, escuchar el sonido, usar un mando, escribir con tu teclado y mover tu mouse.");
    }
}
