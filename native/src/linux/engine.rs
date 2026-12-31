//! Bucle principal: habla con el servidor y administra la captura y las conexiones.

use super::capture::{Screen, Source, Test, ask_screen};
use super::codec::Codec;
use super::encoder::Encoder;
use super::pair::Saved;
use super::peer::{Event, IceServer, Peer, Who};
use super::stream::{Settings, Stream};
use crate::audio::Muted;
use crate::input::{Active, Local, Perms, Shared, TICK, Watch};
use anyhow::{Context, Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::{self, Message, client::IntoClientRequest};

pub struct Options {
    pub server: String,
    pub token: String,
    pub test: Option<Test>,
    pub muted: Muted,
    /// La app nos maneja: por la salida estándar se le dice qué mostrar en la pantalla de puestos.
    pub managed: bool,
}

/// Lo que pide la app de este PC.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum FromApp {
    Muted { muted: Vec<String> },
    Table { table: bool },
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all_fields = "camelCase")]
enum FromServer {
    #[serde(rename = "welcome")]
    Welcome { name: String, #[serde(default)] owner: String, settings: Settings },
    #[serde(rename = "settings")]
    Settings { settings: Settings },
    #[serde(rename = "share.start")]
    ShareStart { #[serde(default)] pick: bool },
    #[serde(rename = "share.stop")]
    ShareStop,
    /// Abrir o cerrar la pantalla de puestos.
    #[serde(rename = "table")]
    Table { #[serde(default)] open: Option<bool> },
    #[serde(rename = "peer.request")]
    PeerRequest { peer_id: String, name: String, perms: Perms },
    #[serde(rename = "peer.accept")]
    PeerAccept { peer_id: String, name: String, identity: String, perms: Perms, ice_servers: Vec<IceServer>, #[serde(default)] codecs: Vec<String> },
    #[serde(rename = "peer.perms")]
    PeerPerms { peer_id: String, perms: Perms },
    #[serde(rename = "peer.close")]
    PeerClose { peer_id: String, #[serde(default)] forget: bool },
    #[serde(rename = "signal")]
    Signal { peer_id: String, data: Value },
    #[serde(rename = "ping")]
    Ping,
}

/// A veces el escritorio deja de entregar la pantalla sin avisar, y quien entra vería para siempre la última imagen.
/// Si al entrar alguien lleva este tiempo sin cambiar, se pide de nuevo; con la pantalla solo quieta no se nota.
const STALE: Duration = Duration::from_secs(2);

/// Sucesos internos que no vienen del servidor.
enum Internal {
    Screen(Result<(Source, Option<String>)>),
    Renewed(Result<(Screen, Option<String>)>),
    Info(String),
    /// Formatos que este equipo sabe codificar.
    Codecs(Vec<Codec>),
    CodecLost(Codec),
    /// Números de jugador de los mandos de este PC.
    Seats(Vec<u8>),
    CaptureFailed(String),
    Decision(String, bool),
}

struct Engine {
    options: Options,
    settings: Settings,
    stream: Option<Arc<Stream>>,
    video: Option<String>,
    asking: Option<JoinHandle<()>>,
    renewing: bool,
    pad_problem: Option<String>,
    peers: HashMap<String, Peer>,
    prompts: HashMap<String, JoinHandle<()>>,
    shared: Shared,
    local: Option<Local>,
    codecs: Vec<Codec>,
    seats: Vec<u8>,
    /// Todavía no se conecta por primera vez: ahí se decide si compartir al abrir.
    fresh: bool,
    events: mpsc::UnboundedSender<Event>,
    internal: mpsc::UnboundedSender<Internal>,
    out: Vec<Value>,
}

/// Se ejecuta hasta que se cancela, reconectando cuando haga falta.
pub async fn run(options: Options, mut app: mpsc::UnboundedReceiver<FromApp>) -> Result<()> {
    let (events, mut events_rx) = mpsc::unbounded_channel();
    let (internal, mut internal_rx) = mpsc::unbounded_channel();
    let mut engine = Engine {
        options,
        settings: Settings::default(),
        stream: None,
        video: None,
        asking: None,
        renewing: false,
        pad_problem: None,
        peers: HashMap::new(),
        prompts: HashMap::new(),
        shared: Shared::default(),
        local: None,
        codecs: vec![Codec::H264],
        seats: vec![],
        fresh: true,
        events,
        internal,
        out: vec![],
    };
    // Solo importa lo último: sin servidor no se acumulan avisos.
    let (own, mut own_rx) = watch::channel(Active::default());
    // La mesa sigue funcionando aunque se corte la conexión con el servidor.
    tokio::spawn({
        let (shared, muted, managed, internal) = (engine.shared.clone(), engine.options.muted.clone(), engine.options.managed, engine.internal.clone());
        async move {
            let mut watch = Watch::default();
            let mut tick = tokio::time::interval(TICK);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = tick.tick() => {
                        let news = watch.look(&shared);
                        if let Some(table) = news.table.filter(|_| managed) {
                            let mut out = std::io::stdout().lock();
                            let _ = writeln!(out, "{table}").and_then(|_| out.flush());
                        }
                        if let Some(seats) = news.seats {
                            let _ = internal.send(Internal::Seats(seats));
                        }
                        if let Some(active) = news.active {
                            own.send_replace(active);
                        }
                    }
                    Some(msg) = app.recv() => match msg {
                        FromApp::Muted { muted: apps } => muted.set(apps),
                        FromApp::Table { table } => shared.pads.lock().unwrap().set_table("", Some(table)),
                    },
                }
            }
        }
    });
    tokio::task::spawn_blocking({
        let internal = engine.internal.clone();
        move || internal.send(Internal::Codecs(Codec::ALL.into_iter().filter(|c| *c == Codec::H264 || Encoder::works(*c)).collect()))
    });
    let mut wait = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        let result = engine.session(&mut events_rx, &mut internal_rx, &mut own_rx).await;
        engine.close_all(false).await;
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
    async fn session(
        &mut self,
        events: &mut mpsc::UnboundedReceiver<Event>,
        internal: &mut mpsc::UnboundedReceiver<Internal>,
        own: &mut watch::Receiver<Active>,
    ) -> Result<()> {
        let url = self.options.server.replacen("http", "ws", 1) + "/ws/host";
        let mut request = url.into_client_request()?;
        request.headers_mut().insert("authorization", format!("Bearer {}", self.options.token).parse()?);
        let connect = tokio::time::timeout(Duration::from_secs(15), tokio_tungstenite::connect_async(request));
        let mut ws = match connect.await.context("el servidor no responde")? {
            Ok((ws, _)) => ws,
            Err(tungstenite::Error::Http(r)) if r.status() == 401 => return Err(Unlinked.into()),
            Err(e) => return Err(e.into()),
        };
        self.pad_problem = crate::input::pad_problem();
        self.hello();
        self.announce();
        self.announce_seats();
        self.announce_codecs();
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
                Ok(()) = own.changed() => {
                    let on = *own.borrow_and_update();
                    self.out.push(json!({ "t": "active", "on": on }));
                }
                _ = tick.tick() => {
                    if heard.elapsed() > Duration::from_secs(50) {
                        bail!("el servidor dejó de responder");
                    }
                    // El permiso puede llegar después: al activarlo desde la app, o un instante después de iniciar sesión.
                    if self.pad_problem.is_some() && crate::input::pad_problem().is_none() {
                        self.pad_problem = None;
                        self.hello();
                        self.peers.values().for_each(Peer::retry_pads);
                    }
                    // Hay un solo codificador para todos: manda la conexión más lenta.
                    if let (Some(stream), Some(kbps)) = (&self.stream, self.peers.values().filter_map(Peer::kbps).min()) {
                        stream.set_kbps(kbps);
                    }
                }
            }
        }
    }

    fn hello(&mut self) {
        self.out.push(json!({ "t": "hello", "platform": "linux", "padProblem": self.pad_problem }));
    }
    fn announce(&mut self) {
        let state = if self.stream.is_some() { "on" } else if self.asking.is_some() { "starting" } else { "off" };
        self.out.push(json!({ "t": "share", "state": state, "video": self.video }));
    }
    fn announce_codecs(&mut self) {
        self.out.push(json!({ "t": "codecs", "codecs": self.codecs }));
    }
    fn announce_seats(&mut self) {
        self.out.push(json!({ "t": "seats", "seats": self.seats }));
    }
    fn share_failed(&mut self, error: String) {
        tracing::error!("no se pudo compartir: {error}");
        self.out.push(json!({ "t": "share", "state": "off", "error": error }));
    }

    async fn on_server(&mut self, msg: FromServer) {
        match msg {
            FromServer::Welcome { name, owner, settings } => {
                self.shared.pads.lock().unwrap().set_host(owner);
                tracing::info!("conectado como «{name}»");
                self.configure(settings);
                let wanted = settings.auto_share && self.options.managed && std::env::var_os("JOYJOY_AUTOSHARE").is_none_or(|v| v != "no");
                if std::mem::take(&mut self.fresh) && wanted {
                    self.share_start(false);
                }
            }
            FromServer::Settings { settings } => self.configure(settings),
            FromServer::ShareStart { pick } => self.share_start(pick),
            FromServer::ShareStop => {
                if let Some(task) = self.asking.take() {
                    task.abort();
                }
                self.close_all(true).await;
                self.stop_stream();
                self.announce();
            }
            FromServer::Table { open } => self.shared.pads.lock().unwrap().set_table("", open),
            FromServer::PeerRequest { peer_id, name, perms } => {
                let (tx, id) = (self.internal.clone(), peer_id.clone());
                let prompt = tokio::spawn(async move {
                    if let Some(accept) = ask_user(&name, perms).await {
                        let _ = tx.send(Internal::Decision(id, accept));
                    }
                });
                self.prompts.insert(peer_id, prompt);
            }
            FromServer::PeerAccept { peer_id, name, identity, perms, ice_servers, codecs } => {
                self.dismiss(&peer_id);
                tracing::info!("{name} entra ({peer_id})");
                // Se pidió otro formato, pero solo sirve si ambos lados lo manejan.
                let wanted = self.settings.codec;
                let able = self.codecs.contains(&wanted) && codecs.iter().any(|c| json!(wanted) == json!(c));
                let codec = if able { wanted } else { Codec::H264 };
                let who = Who { identity, name: name.clone(), perms };
                if let Err(e) = self.peer_open(&peer_id, who, codec, ice_servers).await {
                    tracing::error!("no se pudo conectar con {name}: {e:#}");
                    self.out.push(json!({ "t": "peer.state", "peerId": peer_id, "state": "closed" }));
                }
            }
            FromServer::Ping => self.out.push(json!({ "t": "pong" })),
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
        self.shared.pads.lock().unwrap().set_combo(settings.combo);
        self.update_local();
        self.peers.values().for_each(|p| p.set_max_kbps(settings.max_kbps));
        if let Some(stream) = &self.stream {
            stream.configure(settings);
        }
    }

    /// Los mandos de este PC pasan por la mesa solo mientras se comparte.
    fn update_local(&mut self) {
        match self.stream.is_some() && self.settings.own_pad {
            true if self.local.is_none() => self.local = Some(Local::start(self.shared.clone())),
            false => self.local = None,
            _ => {}
        }
    }
    fn stop_stream(&mut self) {
        self.stream = None;
        self.video = None;
        self.update_local();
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

    /// Reemplaza la captura con el permiso ya concedido, sin preguntar.
    fn renew(&mut self, quiet: Duration) {
        let Some(token) = Saved::load().screen_token.filter(|_| !self.renewing && self.options.test.is_none()) else { return };
        tracing::info!("la pantalla lleva {} s sin cambios: se vuelve a pedir", quiet.as_secs());
        self.renewing = true;
        let tx = self.internal.clone();
        tokio::spawn(async move { tx.send(Internal::Renewed(ask_screen(Some(&token)).await)) });
    }

    async fn on_internal(&mut self, event: Internal) {
        match event {
            Internal::Screen(result) => {
                // Si ya se canceló, se descarta la pantalla recién concedida.
                if self.asking.take().is_none() {
                    return;
                }
                let started = result.and_then(|(source, token)| {
                    remember(token);
                    let (info, lost, failed) = (self.internal.clone(), self.internal.clone(), self.internal.clone());
                    Stream::start(
                        source,
                        self.settings,
                        self.options.muted.clone(),
                        move |v| drop(info.send(Internal::Info(v))),
                        move |c| drop(lost.send(Internal::CodecLost(c))),
                        move |e| drop(failed.send(Internal::CaptureFailed(e))),
                    )
                });
                match started {
                    Ok(stream) => {
                        self.stream = Some(Arc::new(stream));
                        self.update_local();
                        self.announce();
                    }
                    Err(e) => self.share_failed(format!("{e:#}")),
                }
            }
            Internal::Renewed(result) => {
                self.renewing = false;
                let renewed = result.and_then(|(screen, token)| {
                    remember(token);
                    self.stream.as_ref().map_or(Ok(()), |stream| stream.replace(Source::Screen(screen)))
                });
                if let Err(e) = renewed {
                    tracing::warn!("no se pudo renovar la captura: {e:#}");
                }
            }
            Internal::Info(video) => {
                tracing::info!("video: {video}");
                self.video = Some(video);
                self.announce();
            }
            Internal::CaptureFailed(error) => {
                if self.stream.is_some() {
                    self.close_all(false).await;
                    self.stop_stream();
                    self.share_failed(error);
                }
            }
            Internal::Codecs(codecs) => {
                self.codecs = codecs;
                self.announce_codecs();
            }
            Internal::CodecLost(codec) => {
                self.codecs.retain(|c| *c != codec);
                self.announce_codecs();
                // Su app vuelve a entrar sola, y esa vez recibe H.264.
                let affected: Vec<String> = self.peers.iter().filter(|(_, p)| p.codec == codec).map(|(id, _)| id.clone()).collect();
                for id in affected {
                    let _ = self.events.send(Event::Closed(id));
                }
            }
            Internal::Seats(seats) => {
                self.seats = seats;
                self.announce_seats();
            }
            Internal::Decision(peer_id, accept) => {
                self.prompts.remove(&peer_id);
                self.out.push(json!({ "t": "decide", "peerId": peer_id, "accept": accept }));
            }
        }
    }

    async fn peer_open(&mut self, id: &str, who: Who, codec: Codec, ice: Vec<IceServer>) -> Result<()> {
        let stream = self.stream.clone().ok_or_else(|| anyhow!("no se está compartiendo"))?;
        let quiet = stream.quiet();
        if quiet > STALE {
            self.renew(quiet);
        }
        let peer =
            Peer::open(id.into(), who, ice, codec, stream, self.settings.max_kbps, self.shared.clone(), self.events.clone()).await?;
        let offer = peer.offer().await?;
        self.out.push(json!({ "t": "signal", "peerId": id, "data": offer }));
        self.peers.insert(id.into(), peer);
        Ok(())
    }

    async fn on_event(&mut self, event: Event) {
        match event {
            Event::Signal(id, data) => self.out.push(json!({ "t": "signal", "peerId": id, "data": data })),
            Event::Slots(id) => self.send_slots(&id),
            Event::Active(id, on) => self.out.push(json!({ "t": "active", "peerId": id, "on": on })),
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
    /// Con `forget` no se guardan los puestos: los mandos virtuales desaparecen al instante.
    async fn close_all(&mut self, forget: bool) {
        self.prompts.drain().for_each(|(_, p)| p.abort());
        for (_, peer) in self.peers.drain() {
            peer.close(forget).await;
        }
        self.out.clear();
    }
}

/// Guarda el permiso para capturar la misma pantalla la próxima vez.
fn remember(token: Option<String>) {
    if token.is_some() {
        let mut saved = Saved::load();
        saved.screen_token = token;
        if let Err(e) = saved.save() {
            tracing::warn!("no se guardó la elección de pantalla: {e:#}");
        }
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
