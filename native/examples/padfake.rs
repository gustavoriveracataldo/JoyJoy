//! Auxiliar de pruebas: un mando "de verdad" enchufado a este PC, para probar que se puede cambiar de puesto.
//! Uso: padfake <nombre> [8bitdo]. El segundo imita a un 8BitDo Pro 2 por Bluetooth, que numera los botones de corrido.
//! Recibe `tipo código valor` por línea e imprime `rumble <fuerte> <suave>` cuando lo hacen vibrar.

#[cfg(target_os = "linux")]
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    use evdev::uinput::VirtualDevice;
    use evdev::{
        AbsInfo, AbsoluteAxisCode as Abs, AttributeSet, EventSummary, FFEffectCode, FFEffectKind, InputEvent, KeyCode, UInputCode, UinputAbsSetup,
    };
    use std::collections::HashMap;
    use std::io::BufRead;

    let name = std::env::args().nth(1).expect("uso: padfake <nombre>");
    let in_order = std::env::args().nth(2).is_some_and(|kind| kind == "8bitdo");
    let keys: Vec<KeyCode> = if in_order {
        (304..=313).chain([139]).map(KeyCode).collect()
    } else {
        vec![KeyCode::BTN_SOUTH, KeyCode::BTN_EAST, KeyCode::BTN_NORTH, KeyCode::BTN_WEST, KeyCode::BTN_TL, KeyCode::BTN_TR, KeyCode::BTN_SELECT, KeyCode::BTN_START]
    };
    let stick = if in_order { AbsInfo::new(32768, 0, 65535, 255, 4095, 0) } else { AbsInfo::new(0, -32768, 32767, 16, 128, 0) };
    // Gatillos de 10 bits, como los de Xbox One: el mando virtual los tiene de 8.
    let (trigger, hat) = (AbsInfo::new(0, 0, 1023, 0, 0, 0), AbsInfo::new(0, -1, 1, 0, 0, 0));
    let mut builder = VirtualDevice::builder()?
        .name(&name)
        .with_keys(&AttributeSet::from_iter(keys))?
        .with_ff(&AttributeSet::from_iter([FFEffectCode::FF_RUMBLE]))?
        .with_ff_effects_max(4);
    for (axis, info) in [
        (Abs::ABS_X, stick),
        (Abs::ABS_Y, stick),
        (Abs::ABS_RX, stick),
        (Abs::ABS_RY, stick),
        (Abs::ABS_Z, trigger),
        (Abs::ABS_RZ, trigger),
        (Abs::ABS_HAT0X, hat),
        (Abs::ABS_HAT0Y, hat),
    ] {
        builder = builder.with_absolute_axis(&UinputAbsSetup::new(axis, info))?;
    }
    let mut stream = builder.build()?.into_event_stream()?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let n: Vec<i32> = line.split_whitespace().filter_map(|v| v.parse().ok()).collect();
            if let [kind, code, value] = n[..] {
                let _ = tx.send(InputEvent::new(kind as u16, code as u16, value));
            }
        }
    });
    let mut effects = HashMap::new();
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                Some(event) => stream.device_mut().emit(&[event])?,
                None => return Ok(()),
            },
            event = stream.next_event() => match event?.destructure() {
                EventSummary::UInput(ev, UInputCode::UI_FF_UPLOAD, _) => {
                    let mut upload = stream.device_mut().process_ff_upload(ev)?;
                    if let FFEffectKind::Rumble { strong_magnitude, weak_magnitude } = upload.effect().kind {
                        effects.insert(upload.effect_id() as u16, (strong_magnitude, weak_magnitude));
                    }
                    upload.set_retval(0);
                }
                EventSummary::UInput(ev, UInputCode::UI_FF_ERASE, _) => drop(stream.device_mut().process_ff_erase(ev)?),
                EventSummary::ForceFeedback(_, FFEffectCode(id), value) if value > 0 => {
                    let (strong, weak) = effects.get(&id).copied().unwrap_or_default();
                    println!("rumble {strong} {weak}");
                }
                _ => {}
            },
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {}
