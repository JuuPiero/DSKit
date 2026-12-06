// DSKit - KeyDeck: a PC keyboard + touchpad overlay for the 3DS bottom screen, built on InputDeck3DS
// (the sibling checkout `InputDeck3DS`). Engine-independent: the engine feeds the touch screen once per
// frame, reads a PC-style input state (keys held / pressed / released, typed text, mouse) and draws two RGBA
// images on the bottom screen (the toggle tab, and the panel while it is open). Text fields: TextEdit (a value +
// caret edited by the panel's keys) and PromptBox (that value drawn as a box for the top screen); drawText draws
// UTF-8 with the 8x8 console font, Vietnamese marks included.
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
#include <string_view>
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

// An 8x8 bitmap font (MSB = left pixel, 8 bytes per glyph). defaultFont() = libctru's console font on the 3DS,
// none on the PC (characters are drawn as boxes then)
struct Font {
    const uint8_t* glyphs = nullptr;
    int first = 0, count = 0;
};
Font defaultFont();

// UTF-8 text into an RGBA image (opaque pixels), one CharW x LineH cell per code point, the glyph at row
// GlyphTop of its cell: Latin letters with circumflex / breve / horn / stroke and the five Vietnamese tones
// get their marks drawn around the base glyph; other characters outside the font = '?'
constexpr int CharW = 8, LineH = 16, GlyphTop = 6;
void drawText(Image& img, int x, int y, std::string_view utf8, uint32_t rgb, const Font& font);
size_t codePoints(std::string_view utf8);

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

    // glyphs of the panel's labels (defaultFont() unless set)
    void setFont(const Font& font) { font_ = font; }
    const Font& font() const { return font_; }

private:
    void moveTab(int x, int y);  // nearest edge, centred on the finger
    void placeTab();
    void drawTab();
    void addKey(const inputdeck::Event& e, bool fromRelease);
    void releaseAll();

    // (fields largest first: no padding)
    inputdeck::Panel panel_;
    Font font_;
    Image tab_, panelImg_;
    std::string typed_;
    std::vector<inputdeck::Event> events_;
    // tab gesture
    int downX_ = 0, downY_ = 0;
    int edge_ = 2, center_ = 290;  // edge 0 top, 1 right, 2 bottom, 3 left; centre of the tab along it
    int tabX_ = 0, tabY_ = 0;
    uint32_t tabVersion_ = 1, panelVersion_ = 0;
    int mouseDx_ = 0, mouseDy_ = 0, scrollX_ = 0, scrollY_ = 0;
    // input state
    bool held_[CodeCount] = {}, prev_[CodeCount] = {}, pulse_[CodeCount] = {};
    uint8_t mouseHeld_ = 0, mousePrev_ = 0, clickPulse_ = 0;
    bool open_ = false;
    bool tabTouch_ = false, tabDrag_ = false, panelTouch_ = false, gameTouch_ = false;
    bool touching_ = false;
    bool dragging_ = false;
};

// One text value edited with the overlay's keys (a text field's editing session): a caret, Backspace / Delete,
// Left / Right (code points), Home / End and Up / Down (lines), Enter, Escape, Telex at the caret in VI mode
class TextEdit {
public:
    std::string text;
    size_t caret = 0;        // byte offset, always on a code point boundary
    // the characters the field accepts (content types); null = every printable character
    bool (*accept)(const std::string& text, size_t caret, char c, void* user) = nullptr;
    void* user = nullptr;
    int limit = 0;           // most code points, 0 = no limit
    bool multiline = false;  // Enter types '\n' instead of submitting

    void reset(std::string value) { text = std::move(value); caret = text.size(); }

    enum : unsigned { Changed = 1, Moved = 2, Submitted = 4, Cancelled = 8 };
    // the overlay's key events of this frame (in order); stops at Submitted / Cancelled
    unsigned apply(const Overlay& o);
    // one key event (tests, other key sources)
    unsigned key(const inputdeck::Event& e, bool vietnamese);
};

// The value being typed, drawn as a box for the top screen while the panel covers the bottom one (the field
// itself may be under the panel; a blocking prompt has no field at all): a hint line and the value's line around
// the caret (scrolled to keep it visible), Width x Height
class PromptBox {
public:
    static constexpr int Width = 400, Height = 46;
    PromptBox();
    void setFont(const Font& f) { font_ = f; version_++; }
    // repaints when anything shown changed
    void set(std::string_view hint, const TextEdit& e, bool password);
    const Image& image() const { return img_; }
    uint32_t version() const { return version_; }

private:
    void draw(const TextEdit& e);
    Font font_;
    Image img_;
    uint32_t version_ = 1;
    std::string hint_, text_;
    size_t caret_ = (size_t)-1;
    size_t scroll_ = 0;  // first code point shown on the value line
    bool password_ = false;
};

}  // namespace keydeck
}  // namespace dsk
