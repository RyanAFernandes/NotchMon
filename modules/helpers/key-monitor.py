#!/usr/bin/env python3
import ctypes
import ctypes.util
import sys
import time


def main():
    library = ctypes.util.find_library("X11") or "libX11.so.6"
    if not library:
        raise RuntimeError("libX11 is unavailable")

    x11 = ctypes.CDLL(library)
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    x11.XKeysymToKeycode.restype = ctypes.c_uint
    x11.XQueryKeymap.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_char)]
    x11.XQueryKeymap.restype = ctypes.c_int
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]

    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("could not connect to the X11 display")

    keysyms = {
        "alt": (0xFFE9, 0xFFEA),
        "modifier": (
            0xFFE1,
            0xFFE2,
            0xFFE3,
            0xFFE4,
            0xFFE5,
            0xFFE6,
            0xFFE7,
            0xFFE8,
            0xFFEB,
            0xFFEC,
            0xFFED,
            0xFFEE,
            0xFF7F,
            0xFF14,
        ),
    }
    alt_keycodes = {x11.XKeysymToKeycode(display, keysym) for keysym in keysyms["alt"]}
    modifier_keycodes = {
        x11.XKeysymToKeycode(display, keysym)
        for keysym in (*keysyms["alt"], *keysyms["modifier"])
    }
    alt_keycodes.discard(0)
    modifier_keycodes.discard(0)
    if not alt_keycodes:
        x11.XCloseDisplay(display)
        print("ERROR could not resolve Alt keycodes", flush=True)
        return

    keymap = (ctypes.c_char * 32)()

    def pressed_keys():
        x11.XQueryKeymap(display, keymap)
        bitmap = bytes(keymap)
        return {
            keycode
            for keycode in range(256)
            if bitmap[keycode >> 3] & (1 << (keycode & 7))
        }

    current = pressed_keys()
    alt_was_down = bool(current & alt_keycodes)
    chord_used = alt_was_down or any(
        keycode not in modifier_keycodes for keycode in current
    )
    print("READY", flush=True)

    try:
        while True:
            current = pressed_keys()
            alt_is_down = bool(current & alt_keycodes)

            if alt_is_down and not alt_was_down:
                chord_used = False
            if alt_is_down and any(
                keycode not in modifier_keycodes for keycode in current
            ):
                chord_used = True
            if alt_was_down and not alt_is_down and not chord_used:
                print("ALT", flush=True)

            alt_was_down = alt_is_down
            time.sleep(0.02)
    finally:
        x11.XCloseDisplay(display)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"ERROR {error}", flush=True)
