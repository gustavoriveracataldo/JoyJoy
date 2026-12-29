//! Teclas por posición física: `KeyboardEvent.code` y su equivalente en cada sistema.
//! Al enviar posiciones y no letras, cada PC aplica su propia distribución de teclado.

#[derive(Debug, PartialEq, Eq, Hash)]
#[allow(dead_code)] // cada sistema usa solo su columna
pub struct Key {
    code: &'static str,
    /// Código de evdev.
    pub linux: u16,
    /// Scancode; con prefijo `0xE0` si es una tecla extendida.
    pub windows: u16,
}

const fn k(code: &'static str, linux: u16, windows: u16) -> Key {
    Key { code, linux, windows }
}

/// Ordenadas por nombre para buscarlas por bisección.
#[rustfmt::skip]
pub static KEYS: &[Key] = &[
    k("AltLeft", 56, 0x38),
    k("AltRight", 100, 0xE038),
    k("ArrowDown", 108, 0xE050),
    k("ArrowLeft", 105, 0xE04B),
    k("ArrowRight", 106, 0xE04D),
    k("ArrowUp", 103, 0xE048),
    k("Backquote", 41, 0x29),
    k("Backslash", 43, 0x2B),
    k("Backspace", 14, 0xE),
    k("BracketLeft", 26, 0x1A),
    k("BracketRight", 27, 0x1B),
    k("CapsLock", 58, 0x3A),
    k("Comma", 51, 0x33),
    k("ContextMenu", 127, 0xE05D),
    k("ControlLeft", 29, 0x1D),
    k("ControlRight", 97, 0xE01D),
    k("Delete", 111, 0xE053),
    k("Digit0", 11, 0xB),
    k("Digit1", 2, 0x2),
    k("Digit2", 3, 0x3),
    k("Digit3", 4, 0x4),
    k("Digit4", 5, 0x5),
    k("Digit5", 6, 0x6),
    k("Digit6", 7, 0x7),
    k("Digit7", 8, 0x8),
    k("Digit8", 9, 0x9),
    k("Digit9", 10, 0xA),
    k("End", 107, 0xE04F),
    k("Enter", 28, 0x1C),
    k("Equal", 13, 0xD),
    k("Escape", 1, 0x1),
    k("F1", 59, 0x3B),
    k("F10", 68, 0x44),
    k("F11", 87, 0x57),
    k("F12", 88, 0x58),
    k("F13", 183, 0x64),
    k("F2", 60, 0x3C),
    k("F3", 61, 0x3D),
    k("F4", 62, 0x3E),
    k("F5", 63, 0x3F),
    k("F6", 64, 0x40),
    k("F7", 65, 0x41),
    k("F8", 66, 0x42),
    k("F9", 67, 0x43),
    k("Home", 102, 0xE047),
    k("Insert", 110, 0xE052),
    k("IntlBackslash", 86, 0x56),
    k("KeyA", 30, 0x1E),
    k("KeyB", 48, 0x30),
    k("KeyC", 46, 0x2E),
    k("KeyD", 32, 0x20),
    k("KeyE", 18, 0x12),
    k("KeyF", 33, 0x21),
    k("KeyG", 34, 0x22),
    k("KeyH", 35, 0x23),
    k("KeyI", 23, 0x17),
    k("KeyJ", 36, 0x24),
    k("KeyK", 37, 0x25),
    k("KeyL", 38, 0x26),
    k("KeyM", 50, 0x32),
    k("KeyN", 49, 0x31),
    k("KeyO", 24, 0x18),
    k("KeyP", 25, 0x19),
    k("KeyQ", 16, 0x10),
    k("KeyR", 19, 0x13),
    k("KeyS", 31, 0x1F),
    k("KeyT", 20, 0x14),
    k("KeyU", 22, 0x16),
    k("KeyV", 47, 0x2F),
    k("KeyW", 17, 0x11),
    k("KeyX", 45, 0x2D),
    k("KeyY", 21, 0x15),
    k("KeyZ", 44, 0x2C),
    k("MetaLeft", 125, 0xE05B),
    k("MetaRight", 126, 0xE05C),
    k("Minus", 12, 0xC),
    k("NumLock", 69, 0xE045),
    k("Numpad0", 82, 0x52),
    k("Numpad1", 79, 0x4F),
    k("Numpad2", 80, 0x50),
    k("Numpad3", 81, 0x51),
    k("Numpad4", 75, 0x4B),
    k("Numpad5", 76, 0x4C),
    k("Numpad6", 77, 0x4D),
    k("Numpad7", 71, 0x47),
    k("Numpad8", 72, 0x48),
    k("Numpad9", 73, 0x49),
    k("NumpadAdd", 78, 0x4E),
    k("NumpadDecimal", 83, 0x53),
    k("NumpadDivide", 98, 0xE035),
    k("NumpadEnter", 96, 0xE01C),
    k("NumpadMultiply", 55, 0x37),
    k("NumpadSubtract", 74, 0x4A),
    k("PageDown", 109, 0xE051),
    k("PageUp", 104, 0xE049),
    k("Period", 52, 0x34),
    k("PrintScreen", 99, 0xE037),
    k("Quote", 40, 0x28),
    k("ScrollLock", 70, 0x46),
    k("Semicolon", 39, 0x27),
    k("ShiftLeft", 42, 0x2A),
    k("ShiftRight", 54, 0x36),
    k("Slash", 53, 0x35),
    k("Space", 57, 0x39),
    k("Tab", 15, 0xF),
];

pub fn find(code: &str) -> Option<&'static Key> {
    KEYS.binary_search_by(|k| k.code.cmp(code)).ok().map(|i| &KEYS[i])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabla_ordenada_y_sin_repetidos() {
        assert!(KEYS.windows(2).all(|w| w[0].code < w[1].code));
        assert!(KEYS.iter().all(|k| find(k.code) == Some(k)));
        let unique: std::collections::HashSet<_> = KEYS.iter().map(|k| k.linux).collect();
        assert_eq!(unique.len(), KEYS.len());
        assert_eq!(find("KeyA").unwrap().linux, 30);
        assert!(find("Power").is_none());
    }
}
