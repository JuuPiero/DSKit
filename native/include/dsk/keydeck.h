// DSKit - KeyDeck: a PC keyboard + touchpad overlay for the 3DS bottom screen, built on InputDeck3DS
// (the sibling checkout `InputDeck3DS`). Engine-independent: the engine feeds the touch screen once per
// frame, reads a PC-style input state (keys held / pressed / released, typed text, mouse) and draws two RGBA
// images on the bottom screen (the toggle tab, and the panel while it is open).
//
// - A small tab hugs the border of the bottom screen. Tap it to open / close the panel; drag it to move it
//   anywhere along the border (it snaps to the nearest edge).
// - While the panel is closed every touch outside the tab belongs to the game. While it is open the panel owns
//   the whole bottom screen (InputDeck3DS: keyboard, PC / NUM pages, touchpad, split layout).
// - Keys are reported as held while the finger rests on them (WASD for games) and as typed characters on
//   release (text fields), with InputDeck3DS's latched modifiers held together with the key they apply to.
//
// Compiled only by apps that enable it (the sources need InputDeck3DS's include folder and sources).
#pragma once
#include <cstdint>
#include <string>
#include <vector>
#include <inputdeck/panel.h>

namespace dsk {
namespace keydeck {

// PC keys, named like the DOM's KeyboardEvent.code (US layout)
enum Code : uint8_t {
    None,
    KeyA, KeyB, KeyC, KeyD, KeyE, KeyF, KeyG, KeyH, KeyI, KeyJ, KeyK, KeyL, KeyM,
    KeyN, KeyO, KeyP, KeyQ, KeyR, KeyS, KeyT, KeyU, KeyV, KeyW, KeyX, KeyY, KeyZ,
    Digit0, Digit1, Digit2, Digit3, Digit4, Digit5, Digit6, Digit7, Digit8, Digit9,
    Backquote, Minus, Equal, BracketLeft, BracketRight, Backslash, Semicolon, Quote, Comma, Period, Slash,
    Space, Enter, Tab, Backspace, Escape, Delete, Insert, Home, End, PageUp, PageDown,
    ArrowLeft, ArrowRight, ArrowUp, ArrowDown,
    F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12,
    PrintScreen, ScrollLock, Pause, ContextMenu, NumLock, CapsLock,
    ShiftLeft, ControlLeft, AltLeft, MetaLeft,
    Numpad0, Numpad1, Numpad2, Numpad3, Numpad4, Numpad5, Numpad6, Numpad7, Numpad8, Numpad9,
    NumpadDecimal, NumpadDivide, NumpadMultiply, NumpadSubtract, NumpadAdd, NumpadEnter,
    CodeCount
};

// DOM codes ("KeyW", "ArrowUp", "ShiftLeft") and Unity KeyCode names ("W", "UpArrow", "Alpha1", "Return",
// "LeftShift", "Keypad0"...), case-insensitive; None when unknown
Code codeFromName(const char* name);
const char* codeName(Code c);  // DOM code

// mouse buttons of the touchpad (bit masks)
enum MouseButton : uint8_t { MouseLeft = 1, MouseRight = 2, MouseMiddle = 4 };

// An RGBA8 image, rows top-down, straight alpha
struct Image {
    int width = 0, height = 0;
    std::vector<uint8_t> rgba;
};

class Overlay {
public:
    Overlay();
    // screen size of the bottom screen (320 x 240 on the 3DS)
    static constexpr int ScreenW = 320, ScreenH = 240;

    // Feed the touch screen once per frame (also while not touching). Returns true when the touch belongs to the
    // overlay this frame (the tab, or anything while the panel is open): the game must not see it. holdTouchpad = a
    // button the host maps to InputDeck3DS's temporary touchpad (the panel shows it as "L: TRACKPAD").
    bool update(bool touching, int x, int y, uint64_t timeMs, bool holdTouchpad = false);

    bool isOpen() const { return open_; }
    void setOpen(bool open);  // e.g. a text field taking focus opens it, submitting closes it

    // ---- keyboard state of the last update
    bool held(Code c) const { return c < CodeCount && held_[c]; }
    bool pressed(Code c) const { return c < CodeCount && held_[c] && !prev_[c]; }
    bool released(Code c) const { return c < CodeCount && !held_[c] && prev_[c]; }
    bool anyHeld() const;
    bool anyPressed() const;
    // text typed this frame as UTF-8 (Unity's inputString rules: '\b' = Backspace, '\n' = Enter);
    // keys with Ctrl / Alt / Super latched type nothing (shortcuts)
    const std::string& typed() const { return typed_; }
    // InputDeck3DS's EN / VI switch: hosts with a caret apply inputdeck::telex() to typed letters
    bool vietnamese() const { return panel_.vietnamese(); }
    // the key events of this frame (with their modifiers), for hosts that need more than the state above
    const std::vector<inputdeck::Event>& events() const { return events_; }

    // ---- touchpad (mouse) of the last update: relative movement in panel pixels, wheel in pixels
    int mouseDx() const { return mouseDx_; }
    int mouseDy() const { return mouseDy_; }
    int scrollX() const { return scrollX_; }
    int scrollY() const { return scrollY_; }
    uint8_t mouseHeld() const { return mouseHeld_; }
    uint8_t mouseDown() const { return mouseHeld_ & ~mousePrev_; }
    uint8_t mouseUp() const { return mousePrev_ & ~mouseHeld_; }

    // ---- drawing (bottom screen pixels, origin top-left)
    // the tab: its image (fixed size, drawn at tabX / tabY) and the panel (ScreenW x ScreenH, drawn at 0, 0 while open);
    // each version changes when its pixels change (re-upload only then)
    const Image& tabImage() const { return tab_; }
    int tabX() const { return tabX_; }
    int tabY() const { return tabY_; }
    uint32_t tabVersion() const { return tabVersion_; }
    const Image& panelImage();  // repaints when InputDeck3DS asks for it
    uint32_t panelVersion() const { return panelVersion_; }

    // the tab's position along the border: 0 .. perimeter (clockwise from the top-left corner); persisted by hosts
    float tabPosition() const;
    void setTabPosition(float along);

    // 8x8 glyphs of the panel's labels (MSB = left pixel, 8 bytes per character); on the 3DS libctru's console
    // font is used when none is given
    void setFont(const uint8_t* glyphs, int first, int count);

private:
    void moveTab(int x, int y);  // nearest edge, centred on the finger
    void placeTab();
    void drawTab();
    void addKey(const inputdeck::Event& e, bool fromRelease);
    void releaseAll();

    inputdeck::Panel panel_;
    bool open_ = false;
    // tab gesture
    bool tabTouch_ = false, tabDrag_ = false, panelTouch_ = false, gameTouch_ = false;
    bool touching_ = false;
    int downX_ = 0, downY_ = 0;
    int edge_ = 2, center_ = 290;  // edge 0 top, 1 right, 2 bottom, 3 left; centre of the tab along it
    int tabX_ = 0, tabY_ = 0;
    const uint8_t* glyphs_ = nullptr;
    int glyphFirst_ = 0, glyphCount_ = 0;
    Image tab_, panelImg_;
    uint32_t tabVersion_ = 1, panelVersion_ = 0;
    // input state
    bool held_[CodeCount] = {}, prev_[CodeCount] = {}, pulse_[CodeCount] = {};
    std::string typed_;
    std::vector<inputdeck::Event> events_;
    int mouseDx_ = 0, mouseDy_ = 0, scrollX_ = 0, scrollY_ = 0;
    uint8_t mouseHeld_ = 0, mousePrev_ = 0, clickPulse_ = 0;
    bool dragging_ = false;
};

}  // namespace keydeck
}  // namespace dsk
