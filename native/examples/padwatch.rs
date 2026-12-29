//! Auxiliar de pruebas: toma en exclusiva un dispositivo virtual de JoyJoy e imprime sus eventos.
//! Al tomarlo, ni el escritorio ni Steam reciben lo que se presiona durante la prueba.
//! Escribir `rumble` en su entrada estándar hace vibrar el mando, como lo haría un juego.
//! En Windows mira los mandos con XInput, como los juegos, e imprime los mismos códigos: `padwatch 0` es el primero.

#[cfg(target_os = "linux")]
fn main() -> std::io::Result<()> {
    use evdev::{Device, FFEffectData, FFEffectKind, FFReplay, FFTrigger};
    use std::io::BufRead;
    use std::time::{Duration, Instant};

    let name = std::env::args().nth(1).expect("uso: padwatch <nombre>");
    let start = Instant::now();
    let path = loop {
        // Por /sys, para no depender de permisos sobre los demás dispositivos.
        let found = std::fs::read_dir("/sys/class/input")?.flatten().find(|e| {
            e.file_name().to_string_lossy().starts_with("event")
                && std::fs::read_to_string(e.path().join("device/name")).is_ok_and(|n| n.trim() == name)
        });
        if let Some(e) = found {
            break std::path::Path::new("/dev/input").join(e.file_name());
        }
        assert!(start.elapsed() < Duration::from_secs(15), "no apareció {name}");
        std::thread::sleep(Duration::from_millis(20));
    };
    let mut device = loop {
        match Device::open(&path) {
            Ok(d) => break d,
            // udev tarda un instante en conceder el permiso.
            Err(_) if start.elapsed() < Duration::from_secs(20) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(e),
        }
    };
    device.grab()?;
    println!("ready {:04x}:{:04x}", device.input_id().vendor(), device.input_id().product());

    let mut other = Device::open(&path)?;
    std::thread::spawn(move || {
        let mut keep = Vec::new();
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line == "rumble" {
                let data = FFEffectData {
                    direction: 0,
                    trigger: FFTrigger::default(),
                    replay: FFReplay { length: 300, delay: 0 },
                    kind: FFEffectKind::Rumble { strong_magnitude: 0xC000, weak_magnitude: 0x4000 },
                };
                match other.upload_ff_effect(data) {
                    Ok(mut effect) => {
                        effect.play(1).unwrap();
                        keep.push(effect);
                    }
                    Err(e) => println!("rumble-error {e}"),
                }
            }
        }
        std::process::exit(0);
    });
    loop {
        match device.fetch_events() {
            Ok(events) => events.filter(|e| e.event_type().0 != 0).for_each(|e| println!("{} {} {}", e.event_type().0, e.code(), e.value())),
            Err(_) => {
                println!("gone");
                return Ok(());
            }
        }
    }
}

#[cfg(windows)]
fn main() {
    use std::io::BufRead;
    use std::time::Duration;
    use windows_sys::Win32::UI::Input::XboxController::*;

    const BUTTONS: [(u16, u16); 8] = [
        (XINPUT_GAMEPAD_A, 304),
        (XINPUT_GAMEPAD_B, 305),
        (XINPUT_GAMEPAD_X, 307),
        (XINPUT_GAMEPAD_Y, 308),
        (XINPUT_GAMEPAD_LEFT_SHOULDER, 310),
        (XINPUT_GAMEPAD_RIGHT_SHOULDER, 311),
        (XINPUT_GAMEPAD_BACK, 314),
        (XINPUT_GAMEPAD_START, 315),
    ];
    let index: u32 = std::env::args().nth(1).and_then(|n| n.parse().ok()).expect("uso: padwatch <0 a 3>");
    let read = || {
        // SAFETY: la estructura es válida y XInput solo la escribe durante la llamada.
        let mut state: XINPUT_STATE = unsafe { std::mem::zeroed() };
        (unsafe { XInputGetState(index, &mut state) } == 0).then_some(state.Gamepad)
    };
    let mut last = loop {
        match read() {
            Some(pad) => break pad.wButtons,
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    };
    println!("ready 045e:028e");
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line == "rumble" {
                for motor in [0xC000, 0] {
                    // SAFETY: como arriba.
                    unsafe { XInputSetState(index, &XINPUT_VIBRATION { wLeftMotorSpeed: motor, wRightMotorSpeed: motor / 3 }) };
                    std::thread::sleep(Duration::from_millis(300));
                }
            }
        }
        std::process::exit(0);
    });
    while let Some(pad) = read() {
        for (bit, code) in BUTTONS {
            if (last ^ pad.wButtons) & bit != 0 {
                println!("1 {code} {}", (pad.wButtons & bit != 0) as u8);
            }
        }
        last = pad.wButtons;
        std::thread::sleep(Duration::from_millis(4));
    }
    println!("gone");
}

#[cfg(not(any(target_os = "linux", windows)))]
fn main() {}
