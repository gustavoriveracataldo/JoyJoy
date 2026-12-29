//! Windows: mandos con el driver ViGEmBus; teclado y mouse con SendInput.

use super::{PadState, Rumble, RumbleSink, button, keymap};
use std::sync::Arc;
use vigem_client::{Client, TargetId, XButtons, XGamepad, Xbox360Wired};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;

pub struct Pad {
    target: Xbox360Wired<Arc<Client>>,
}

fn explain(e: vigem_client::Error) -> String {
    match e {
        vigem_client::Error::BusNotFound => "Falta instalar el driver ViGEmBus en el PC que comparte. Es gratuito: github.com/nefarius/ViGEmBus/releases".into(),
        e => format!("No se pudo crear el mando virtual: {e}"),
    }
}

pub fn check_pads() -> Result<(), String> {
    Client::connect().map(drop).map_err(explain)
}

impl Pad {
    pub fn open(_number: u8, rumble: RumbleSink) -> Result<Self, String> {
        let client = Arc::new(Client::connect().map_err(explain)?);
        let mut target = Xbox360Wired::new(client, TargetId::XBOX360_WIRED);
        target.plugin().map_err(explain)?;
        target.wait_ready().map_err(explain)?;
        if let Ok(request) = target.request_notification() {
            // El hilo termina solo cuando se desenchufa el mando.
            request.spawn_thread(move |_, n| {
                let on = n.large_motor != 0 || n.small_motor != 0;
                rumble.send(Rumble { strong: n.large_motor as u16 * 257, weak: n.small_motor as u16 * 257, ms: if on { 5000 } else { 0 } });
            });
        }
        Ok(Pad { target })
    }

    pub fn apply(&mut self, s: PadState) {
        let mut raw = 0;
        for (bit, x) in [
            (button::A, XButtons::A),
            (button::B, XButtons::B),
            (button::X, XButtons::X),
            (button::Y, XButtons::Y),
            (button::LB, XButtons::LB),
            (button::RB, XButtons::RB),
            (button::GUIDE, XButtons::GUIDE),
            (button::BACK, XButtons::BACK),
            (button::START, XButtons::START),
            (button::L3, XButtons::LTHUMB),
            (button::R3, XButtons::RTHUMB),
            (button::UP, XButtons::UP),
            (button::DOWN, XButtons::DOWN),
            (button::LEFT, XButtons::LEFT),
            (button::RIGHT, XButtons::RIGHT),
        ] {
            if s.buttons & bit != 0 {
                raw |= x;
            }
        }
        // En XInput el eje vertical crece hacia arriba; `!v` lo invierte sin desbordar.
        let _ = self.target.update(&XGamepad {
            buttons: XButtons { raw },
            left_trigger: s.lt,
            right_trigger: s.rt,
            thumb_lx: s.lx,
            thumb_ly: !s.ly,
            thumb_rx: s.rx,
            thumb_ry: !s.ry,
        });
    }
}

pub struct Desk;

fn send(input: INPUT) {
    // SAFETY: se pasa un único INPUT bien formado y su tamaño real.
    unsafe { SendInput(1, &input, size_of::<INPUT>() as i32) };
}

fn mouse(dx: i32, dy: i32, data: i32, flags: MOUSE_EVENT_FLAGS) {
    let mi = MOUSEINPUT { dx, dy, mouseData: data as _, dwFlags: flags, time: 0, dwExtraInfo: 0 };
    send(INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi } });
}

impl Desk {
    pub fn open() -> Result<Self, String> {
        Ok(Desk)
    }
    pub fn key(&mut self, key: &keymap::Key, down: bool) {
        let mut flags = KEYEVENTF_SCANCODE;
        if key.windows & 0xE000 != 0 {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if !down {
            flags |= KEYEVENTF_KEYUP;
        }
        let ki = KEYBDINPUT { wVk: 0, wScan: key.windows & 0xFF, dwFlags: flags, time: 0, dwExtraInfo: 0 };
        send(INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki } });
    }
    pub fn button(&mut self, b: u8, down: bool) {
        let (on, off, data) = match b {
            0 => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 0),
            1 => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 0),
            2 => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 0),
            n => (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, n as i32 - 2),
        };
        mouse(0, 0, data, if down { on } else { off });
    }
    pub fn motion(&mut self, dx: i32, dy: i32) {
        mouse(dx, dy, 0, MOUSEEVENTF_MOVE);
    }
    pub fn wheel(&mut self, dx: i32, dy: i32) {
        if dy != 0 {
            mouse(0, 0, -dy * 120, MOUSEEVENTF_WHEEL);
        }
        if dx != 0 {
            mouse(0, 0, dx * 120, MOUSEEVENTF_HWHEEL);
        }
    }
}
