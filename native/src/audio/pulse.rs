//! Linux: PulseAudio, o PipeWire a través de su compatibilidad con PulseAudio.
//! Cada app que suena es un «sink input», y se puede grabar por separado sin tocar lo que oyes.

use super::mix::Mixer;
use super::{App, BLOCK, Muted, RATE};
use anyhow::{Result, anyhow, bail};
use libpulse_binding as pulse;
use pulse::callbacks::ListResult;
use pulse::context::subscribe::InterestMaskSet;
use pulse::context::{self, Context};
use pulse::def::BufferAttr;
use pulse::mainloop::standard::Mainloop;
use pulse::sample::{Format, Spec};
use pulse::stream::{self, PeekResult, Stream};
use pulse::time::MicroSeconds;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

struct Server {
    // En este orden: el contexto se suelta antes que su bucle.
    ctx: Context,
    mainloop: Mainloop,
}

/// Steam anota en cada juego su número, también en los que corren con Proton, y guarda su icono con ese nombre.
fn steam_icon(pid: &str) -> Option<String> {
    let env = std::fs::read(format!("/proc/{}/environ", pid.parse::<u32>().ok()?)).ok()?;
    let id = env.split(|b| *b == 0).find_map(|v| v.strip_prefix(b"SteamAppId="))?;
    let id: u32 = std::str::from_utf8(id).ok()?.parse().ok()?;
    (id > 0).then(|| format!("steam_icon_{id}"))
}

type Found = Rc<RefCell<Option<Vec<(u32, App)>>>>;

impl Server {
    fn connect() -> Result<Self> {
        let mainloop = Mainloop::new().ok_or_else(|| anyhow!("no se pudo iniciar PulseAudio"))?;
        let mut ctx = Context::new(&mainloop, "JoyJoy").ok_or_else(|| anyhow!("no se pudo iniciar PulseAudio"))?;
        ctx.connect(None, context::FlagSet::NOAUTOSPAWN, None).map_err(|e| anyhow!("no hay servidor de sonido: {e}"))?;
        let mut server = Server { ctx, mainloop };
        let limit = Instant::now() + Duration::from_secs(3);
        while server.ctx.get_state() != context::State::Ready {
            server.pump()?;
            if Instant::now() > limit {
                bail!("el servidor de sonido no responde");
            }
        }
        Ok(server)
    }

    /// Atiende lo que haya llegado; espera 5 ms como máximo.
    fn pump(&mut self) -> Result<()> {
        self.mainloop
            .prepare(Some(MicroSeconds(5000)))
            .and_then(|_| self.mainloop.poll())
            .and_then(|_| self.mainloop.dispatch())
            .map_err(|e| anyhow!("PulseAudio: {e}"))?;
        if !self.ctx.get_state().is_good() {
            bail!("se cortó la conexión con el servidor de sonido");
        }
        Ok(())
    }

    /// Pide las apps con sonido; la respuesta aparece después en `found`.
    fn list(&self, found: Found) {
        let mut apps = vec![];
        self.ctx.introspect().get_sink_input_info_list(move |item| match item {
            ListResult::Item(i) => {
                let prop = |key| i.proplist.get_str(key);
                // Los desvíos internos (loopback, filtros, salidas combinadas) repiten lo que ya suena en otra parte.
                let internal = prop("node.link-group").is_some()
                    || i.driver.as_ref().is_some_and(|d| d.contains("module-loopback") || d.contains("module-combine"));
                let app = App::new(prop("application.process.binary").as_deref(), prop("application.name").as_deref(), !i.corked);
                if let (false, Some(mut app)) = (internal, app) {
                    let flatpak = prop("pipewire.access.portal.app_id");
                    // Dentro de un Flatpak el número de proceso es otro.
                    let game = prop("application.process.id").filter(|_| flatpak.is_none()).and_then(|pid| steam_icon(&pid));
                    let known = [flatpak, game, prop("application.icon_name"), prop("application.id")];
                    app.icon = known.into_iter().flatten().filter(|n| !n.is_empty()).collect();
                    apps.push((i.index, app));
                }
            }
            ListResult::End | ListResult::Error => *found.borrow_mut() = Some(std::mem::take(&mut apps)),
        });
    }

    /// Graba solo lo que emite una app.
    fn tap(&mut self, input: u32) -> Option<Stream> {
        let spec = Spec { format: Format::F32le, rate: RATE, channels: 2 };
        let attr = BufferAttr { maxlength: u32::MAX, tlength: u32::MAX, prebuf: u32::MAX, minreq: u32::MAX, fragsize: (BLOCK * 8) as u32 };
        let mut stream = Stream::new(&mut self.ctx, "Sonido para tus amigos", &spec, None)?;
        stream.set_monitor_stream(input).ok()?;
        stream.connect_record(None, Some(&attr), stream::FlagSet::ADJUST_LATENCY).ok()?;
        Some(stream)
    }
}

pub fn apps() -> Result<Vec<App>> {
    let mut server = Server::connect()?;
    let found = Found::default();
    server.list(found.clone());
    let limit = Instant::now() + Duration::from_secs(3);
    loop {
        server.pump()?;
        if let Some(apps) = found.take() {
            return Ok(apps.into_iter().map(|(_, app)| app).collect());
        }
        if Instant::now() > limit {
            bail!("el servidor de sonido no responde");
        }
    }
}

pub fn run(muted: &Muted, stop: &AtomicBool, out: &mut dyn FnMut(&[f32])) -> Result<()> {
    let mut server = Server::connect()?;
    let changed = Rc::new(Cell::new(true));
    server.ctx.set_subscribe_callback(Some(Box::new({
        let changed = changed.clone();
        move |_, _, _| changed.set(true)
    })));
    server.ctx.subscribe(InterestMaskSet::SINK_INPUT, |_| {});

    let found = Found::default();
    let mut version = muted.version();
    let mut asking = false;
    // `None`: esa app ya no se pudo grabar; no se insiste hasta que abra otra vez su sonido.
    let mut taps: HashMap<u32, Option<Stream>> = HashMap::new();
    let mut mixer = Mixer::new();
    while !stop.load(Ordering::Relaxed) {
        server.pump()?;
        if version != muted.version() {
            version = muted.version();
            changed.set(true);
        }
        if !asking && changed.replace(false) {
            asking = true;
            server.list(found.clone());
        }
        if let Some(apps) = found.take() {
            asking = false;
            let wanted: Vec<u32> = apps.iter().filter(|(_, app)| !muted.silences(&app.key)).map(|(input, _)| *input).collect();
            taps.retain(|input, tap| {
                let keep = wanted.contains(input);
                if !keep {
                    mixer.remove(*input);
                    tap.as_mut().map(Stream::disconnect);
                }
                keep
            });
            for input in wanted {
                taps.entry(input).or_insert_with(|| server.tap(input));
            }
        }
        for (input, tap) in &mut taps {
            let Some(stream) = tap else { continue };
            match stream.get_state() {
                stream::State::Ready => {}
                stream::State::Failed | stream::State::Terminated => {
                    mixer.remove(*input);
                    *tap = None;
                    continue;
                }
                _ => continue,
            }
            loop {
                match stream.peek() {
                    Ok(PeekResult::Data(data)) => {
                        let samples: Vec<f32> = data.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
                        mixer.push(*input, &samples);
                    }
                    Ok(PeekResult::Hole(_)) => {}
                    Ok(PeekResult::Empty) | Err(_) => break,
                }
                let _ = stream.discard();
            }
        }
        mixer.tick(out);
    }
    Ok(())
}
