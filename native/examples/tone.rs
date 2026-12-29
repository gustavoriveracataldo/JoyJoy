//! Auxiliar de pruebas para Windows: emite un tono continuo por la salida predeterminada. Uso: tone <hz>
//! Copiado con otro nombre, el sistema lo ve como una app distinta.

#[cfg(windows)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use wasapi::{DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat, initialize_mta};

    let hz: f32 = std::env::args().nth(1).ok_or("uso: tone <hz>")?.parse()?;
    initialize_mta().ok()?;
    let device = DeviceEnumerator::new()?.get_default_device(Direction::Render)?;
    let mut client = device.get_iaudioclient()?;
    let format = WaveFormat::new(32, 32, SampleType::Float, 48_000, 2, None);
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 1_000_000 };
    client.initialize_client(&format, Direction::Render, mode, None)?;
    let event = client.set_get_eventhandle()?;
    let render = client.get_audiorenderclient()?;
    client.start_stream()?;
    let mut frame = 0u32;
    loop {
        let free = client.get_available_space_in_frames()?;
        let data: Vec<u8> = (0..free)
            .flat_map(|i| {
                let t = (frame.wrapping_add(i) % 48_000) as f32 / 48_000.0;
                let s = ((t * hz * std::f32::consts::TAU).sin() * 0.2).to_le_bytes();
                [s, s].concat()
            })
            .collect();
        frame = frame.wrapping_add(free);
        render.write_to_device(&data, None)?;
        event.wait_for_event(2000)?;
    }
}

#[cfg(not(windows))]
fn main() {}
