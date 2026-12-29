//! Captura de pantalla (portal de Wayland + PipeWire) y del sonido del sistema.

use crate::audio::{self, Muted};
use anyhow::{Context, Result, anyhow};
use ashpd::desktop::screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType};
use ashpd::desktop::{PersistMode, Session};
use bytes::Bytes;
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app::{AppSink, AppSinkCallbacks, AppSrc};
use std::os::fd::{AsRawFd, OwnedFd};

pub enum Source {
    Screen(Screen),
    Test(Test),
}

/// Imagen de prueba, para comprobar la conexión sin compartir la pantalla real.
#[derive(Clone, Copy)]
pub struct Test {
    /// Con un tono en vez del sonido real.
    pub tone: bool,
}

/// Permiso de captura concedido por el escritorio. Al soltarlo, KDE deja de compartir.
pub struct Screen {
    fd: OwnedFd,
    node: u32,
    session: Option<Session<Screencast>>,
}

impl Drop for Screen {
    fn drop(&mut self) {
        if let Some(session) = self.session.take() {
            tokio::spawn(async move {
                let _ = session.close().await;
            });
        }
    }
}

/// Pide al escritorio la pantalla. Con un `token` anterior válido no vuelve a preguntar.
/// Devuelve también el token para la próxima vez.
pub async fn ask_screen(token: Option<&str>) -> Result<(Screen, Option<String>)> {
    let proxy = Screencast::new().await.context("el escritorio no ofrece captura de pantalla (xdg-desktop-portal)")?;
    let session = proxy.create_session(Default::default()).await?;
    let options = SelectSourcesOptions::default()
        .set_cursor_mode(CursorMode::EMBEDDED)
        .set_sources(SourceType::MONITOR | SourceType::WINDOW)
        .set_multiple(false)
        .set_persist_mode(PersistMode::ExplicitlyRevoked)
        .set_restore_token(token);
    proxy.select_sources(&session, options).await?;
    let response = proxy.start(&session, None, Default::default()).await?.response().map_err(|e| match e {
        ashpd::Error::Response(_) => anyhow!("no se eligió ninguna pantalla"),
        e => e.into(),
    })?;
    let node = response.streams().first().ok_or_else(|| anyhow!("no se eligió ninguna pantalla"))?.pipe_wire_node_id();
    let fd = proxy.open_pipe_wire_remote(&session, Default::default()).await?;
    Ok((Screen { fd, node, session: Some(session) }, response.restore_token().map(str::to_owned)))
}

/// Tuberías de GStreamer en marcha; se detienen al soltarlas.
pub struct Capture {
    sound: Option<audio::Capture>,
    pipelines: Vec<gst::Pipeline>,
    _source: Source,
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.sound = None;
        for p in &self.pipelines {
            let _ = p.set_state(gst::State::Null);
        }
    }
}

fn launch(description: &str, mut on_sample: impl FnMut(gst::Sample) + Send + 'static, on_error: impl Fn(String) + Send + Sync + 'static) -> Result<gst::Pipeline> {
    let pipeline = gst::parse::launch(description)?.downcast::<gst::Pipeline>().map_err(|_| anyhow!("tubería inválida"))?;
    let sink = pipeline.by_name("sink").and_then(|e| e.downcast::<AppSink>().ok()).ok_or_else(|| anyhow!("tubería sin salida"))?;
    let callbacks = AppSinkCallbacks::builder().new_sample(move |sink| {
        on_sample(sink.pull_sample().map_err(|_| gst::FlowError::Eos)?);
        Ok(gst::FlowSuccess::Ok)
    });
    sink.set_callbacks(callbacks.build());
    pipeline.bus().ok_or_else(|| anyhow!("tubería sin bus"))?.set_sync_handler(move |_, msg| {
        match msg.view() {
            gst::MessageView::Error(e) => on_error(e.error().to_string()),
            gst::MessageView::Eos(_) => on_error("la captura terminó".into()),
            _ => {}
        }
        gst::BusSyncReply::Drop
    });
    if let Err(e) = pipeline.set_state(gst::State::Playing) {
        let _ = pipeline.set_state(gst::State::Null);
        return Err(e.into());
    }
    Ok(pipeline)
}

/// Comprueba que estén los complementos de GStreamer necesarios.
pub fn check() -> Result<()> {
    gst::init()?;
    for name in ["pipewiresrc", "appsrc", "audioconvert", "videoconvert", "audioresample", "opusenc", "appsink"] {
        gst::ElementFactory::find(name).ok_or_else(|| anyhow!("falta el complemento de GStreamer «{name}»"))?;
    }
    Ok(())
}

pub const AUDIO_FRAME_MS: u64 = 10;

pub fn start(
    source: Source,
    muted: Muted,
    on_video: impl FnMut(gst::Sample) + Send + 'static,
    mut on_audio: impl FnMut(Bytes) + Send + 'static,
    on_error: impl Fn(String) + Send + Sync + 'static,
) -> Result<Capture> {
    gst::init()?;
    const SYSTEM_SOUND: &str =
        "appsrc name=src is-live=true format=time max-buffers=5 leaky-type=downstream caps=audio/x-raw,format=F32LE,rate=48000,channels=2,layout=interleaved";
    let (video_src, audio_src) = match &source {
        Source::Screen(s) => (format!("pipewiresrc fd={} path={} do-timestamp=true", s.fd.as_raw_fd(), s.node), SYSTEM_SOUND),
        Source::Test(test) => (
            "videotestsrc is-live=true pattern=smpte ! video/x-raw,width=1280,height=720,framerate=60/1".into(),
            if test.tone { "audiotestsrc is-live=true wave=sine freq=440 volume=0.2 samplesperbuffer=480" } else { SYSTEM_SOUND },
        ),
    };
    let video = launch(
        &format!("{video_src} ! videoconvert ! video/x-raw,format=(string){{BGRx,BGRA}} ! appsink name=sink max-buffers=1 drop=true sync=false"),
        on_video,
        on_error,
    )
    .context("no se pudo iniciar la captura de video")?;
    let mut capture = Capture { sound: None, pipelines: vec![video], _source: source };

    let audio = launch(
        &format!(
            "{audio_src} ! audioconvert ! audioresample ! audio/x-raw,rate=48000,channels=2 ! queue max-size-buffers=5 leaky=downstream \
             ! opusenc bitrate=128000 frame-size={AUDIO_FRAME_MS} audio-type=restricted-lowdelay inband-fec=true packet-loss-percentage=5 \
             ! appsink name=sink max-buffers=10 drop=true sync=false"
        ),
        move |sample| {
            if let Some(map) = sample.buffer().and_then(|b| b.map_readable().ok()) {
                on_audio(Bytes::copy_from_slice(&map));
            }
        },
        |e| tracing::warn!("audio: {e}"),
    );
    let audio = audio.and_then(|p| {
        if let Some(src) = p.by_name("src").and_then(|e| e.downcast::<AppSrc>().ok()) {
            capture.sound = Some(feed(src, muted)?);
        }
        Ok(p)
    });
    match audio {
        Ok(p) => capture.pipelines.push(p),
        // Sin sonido todavía se puede jugar: no se cancela la sesión.
        Err(e) => tracing::warn!("se comparte sin sonido: {e:#}"),
    }
    Ok(capture)
}

/// Entrega a la tubería el sonido de este PC, sin las apps silenciadas.
fn feed(src: AppSrc, muted: Muted) -> Result<audio::Capture> {
    let mut blocks = 0;
    audio::start(muted, move |block| {
        let bytes: Vec<u8> = block.iter().flat_map(|s| s.to_le_bytes()).collect();
        let mut buffer = gst::Buffer::from_slice(bytes);
        if let Some(buffer) = buffer.get_mut() {
            buffer.set_pts(gst::ClockTime::from_mseconds(blocks * AUDIO_FRAME_MS));
            buffer.set_duration(gst::ClockTime::from_mseconds(AUDIO_FRAME_MS));
        }
        blocks += 1;
        // Falla solo cuando la tubería ya se está cerrando.
        let _ = src.push_buffer(buffer);
    })
}
