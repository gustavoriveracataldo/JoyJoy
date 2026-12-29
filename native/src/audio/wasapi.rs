//! Windows: captura de sonido por proceso. Necesita Windows 10 versión 2004 o posterior.

use super::mix::Mixer;
use super::tree::{Process, Processes, choose, owner};
use super::{App, Muted, RATE, key};
use anyhow::{Context, Result, bail};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use wasapi::{
    AudioCaptureClient, AudioClient, DeviceEnumerator, DeviceState, Direction, Handle, SampleType, SessionState, StreamMode, WaveFormat, initialize_mta,
};
use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW};

const FRAME: usize = 8; // dos canales de f32

fn processes() -> Processes {
    let mut all = Processes::new();
    // SAFETY: la foto se cierra al terminar y `entry` lleva su tamaño real.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return all;
        }
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..std::mem::zeroed() };
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
            all.insert(entry.th32ProcessID, Process { parent: entry.th32ParentProcessID, key: key(&name) });
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }
    all
}

/// Ruta del ejecutable de un proceso, si Windows deja verla.
fn program(pid: u32) -> Option<String> {
    let mut path = [0u16; 1024];
    let mut len = path.len() as u32;
    // SAFETY: `len` entra con el tamaño del búfer y sale con lo escrito; el proceso se cierra al terminar.
    let found = unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let found = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, path.as_mut_ptr(), &mut len) != 0;
        CloseHandle(process);
        found
    };
    found.then(|| String::from_utf16_lossy(&path[..len as usize]))
}

/// Procesos con el sonido abierto en cualquier salida, y si están sonando.
fn sessions() -> Result<Vec<(u32, bool)>> {
    let mut found = vec![];
    let devices = DeviceEnumerator::new()?.get_device_collection(Direction::Render)?;
    for device in (0..devices.get_nbr_devices()?).filter_map(|i| devices.get_device_at_index(i).ok()) {
        if !matches!(device.get_state(), Ok(DeviceState::Active)) {
            continue;
        }
        let Ok(list) = device.get_iaudiosessionmanager().and_then(|m| m.get_audiosessionenumerator()) else { continue };
        for session in (0..list.get_count()?).filter_map(|i| list.get_session(i).ok()) {
            let state = session.get_state().unwrap_or(SessionState::Expired);
            // El 0 son los avisos del sistema, que no pertenecen a ningún proceso.
            if let (Ok(pid @ 1..), false) = (session.get_process_id(), matches!(state, SessionState::Expired)) {
                found.push((pid, matches!(state, SessionState::Active)));
            }
        }
    }
    Ok(found)
}

struct Tap {
    client: AudioClient,
    capture: AudioCaptureClient,
    _event: Handle,
}

impl Tap {
    fn open(pid: u32) -> Result<Tap> {
        let format = WaveFormat::new(32, 32, SampleType::Float, RATE as usize, 2, None);
        let mut client = AudioClient::new_application_loopback_client(pid, true)?;
        let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
        client.initialize_client(&format, Direction::Capture, mode, None)?;
        let event = client.set_get_eventhandle()?;
        let capture = client.get_audiocaptureclient()?;
        client.start_stream()?;
        Ok(Tap { client, capture, _event: event })
    }
    fn read(&self, queue: &mut VecDeque<u8>) -> Result<()> {
        while self.capture.get_next_packet_size()?.unwrap_or(0) > 0 {
            self.capture.read_from_device_to_deque(queue)?;
        }
        Ok(())
    }
}
impl Drop for Tap {
    fn drop(&mut self) {
        let _ = self.client.stop_stream();
    }
}

fn start_com() -> Result<()> {
    initialize_mta().ok().context("no se pudo iniciar el sonido de Windows")
}

pub fn apps() -> Result<Vec<App>> {
    start_com()?;
    // Comprueba de paso que este Windows sepa separar el sonido por app.
    if Tap::open(std::process::id()).is_err() {
        bail!("Para elegir qué apps se oyen hace falta Windows 10 versión 2004 o posterior.");
    }
    let all = processes();
    let app = |(pid, playing)| {
        let (pid, name) = owner(&all, pid)?;
        let app = App::new(Some(name), None, playing)?;
        Some(App { icon: program(pid).into_iter().collect(), ..app })
    };
    Ok(sessions()?.into_iter().filter_map(app).collect())
}

pub fn run(muted: &Muted, stop: &AtomicBool, out: &mut dyn FnMut(&[f32])) -> Result<()> {
    start_com()?;
    // `None`: ese proceso no se pudo capturar; no se insiste mientras siga abierto.
    let mut taps: HashMap<u32, Option<Tap>> = HashMap::new();
    let mut mixer = Mixer::new();
    let mut queue = VecDeque::new();
    let mut version = muted.version();
    let mut look = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        if Instant::now() >= look || version != muted.version() {
            version = muted.version();
            look = Instant::now() + Duration::from_millis(500);
            let sounding: Vec<u32> = sessions()?.into_iter().map(|(pid, _)| pid).collect();
            let wanted = choose(&processes(), &sounding, |key| muted.silences(key));
            taps.retain(|pid, _| {
                let keep = wanted.contains(pid);
                if !keep {
                    mixer.remove(*pid);
                }
                keep
            });
            for pid in wanted {
                taps.entry(pid).or_insert_with(|| Tap::open(pid).map_err(|e| eprintln!("sonido del proceso {pid}: {e:#}")).ok());
            }
        }
        for (pid, slot) in &mut taps {
            let Some(tap) = slot else { continue };
            queue.clear();
            if tap.read(&mut queue).is_err() {
                mixer.remove(*pid);
                *slot = None;
                continue;
            }
            let bytes = queue.make_contiguous();
            debug_assert_eq!(bytes.len() % FRAME, 0);
            let samples: Vec<f32> = bytes.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
            if !samples.is_empty() {
                mixer.push(*pid, &samples);
            }
        }
        mixer.tick(out);
        std::thread::sleep(Duration::from_millis(4));
    }
    Ok(())
}
