// DSKit - KeyDeck overlay (see dsk/keydeck.h).
#include "dsk/keydeck.h"
#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <cstring>
#ifdef __3DS__
#include <3ds.h>
#endif

namespace dsk {
namespace keydeck {

using inputdeck::EventType;
using inputdeck::Key;

namespace {

constexpr int TabLong = 36, TabThick = 22, TabImage = 36;
constexpr int DragSlop = 6;
// colours of InputDeck3DS's theme
constexpr uint32_t ColRim = 0x2b4055, ColSurface = 0x1b2a3c, ColActive = 0x178f96, ColLight = 0xe8f2fa;

const char* const kNames[CodeCount] = {
    "",
    "KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG", "KeyH", "KeyI", "KeyJ", "KeyK", "KeyL", "KeyM",
    "KeyN", "KeyO", "KeyP", "KeyQ", "KeyR", "KeyS", "KeyT", "KeyU", "KeyV", "KeyW", "KeyX", "KeyY", "KeyZ",
    "Digit0", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9",
    "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash",
    "Space", "Enter", "Tab", "Backspace", "Escape", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
    "PrintScreen", "ScrollLock", "Pause", "ContextMenu", "NumLock", "CapsLock",
    "ShiftLeft", "ControlLeft", "AltLeft", "MetaLeft",
    "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4", "Numpad5", "Numpad6", "Numpad7", "Numpad8", "Numpad9",
    "NumpadDecimal", "NumpadDivide", "NumpadMultiply", "NumpadSubtract", "NumpadAdd", "NumpadEnter",
};

bool ieq(const char* a, const char* b) {
    for (; *a && *b; a++, b++)
        if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
    return *a == *b;
}

// a character of the US layout: its key and whether Shift makes it
Code charCode(char c, bool& shift) {
    shift = false;
    if (c >= 'a' && c <= 'z') return Code(KeyA + (c - 'a'));
    if (c >= 'A' && c <= 'Z') { shift = true; return Code(KeyA + (c - 'A')); }
    if (c >= '0' && c <= '9') return Code(Digit0 + (c - '0'));
    static const char plain[] = "`-=[]\\;',./";
    static const char shifted[] = "~_+{}|:\"<>?";
    static const Code codes[] = {Backquote, Minus, Equal, BracketLeft, BracketRight, Backslash, Semicolon, Quote, Comma, Period, Slash};
    for (int i = 0; plain[i]; i++) {
        if (c == plain[i]) return codes[i];
        if (c == shifted[i]) { shift = true; return codes[i]; }
    }
    static const char digitsShifted[] = ")!@#$%^&*(";
    for (int i = 0; i < 10; i++)
        if (c == digitsShifted[i]) { shift = true; return Code(Digit0 + i); }
    if (c == ' ') return Space;
    return None;
}

Code keyCode(const inputdeck::Event& e, bool& shift) {
    shift = false;
    switch (e.key) {
        case Key::Character: return charCode(e.character, shift);
        case Key::Tab: return Tab;
        case Key::Backspace: return Backspace;
        case Key::Enter: return Enter;
        case Key::Space: return Space;
        case Key::Escape: return Escape;
        case Key::Delete: return Delete;
        case Key::Insert: return Insert;
        case Key::Home: return Home;
        case Key::End: return End;
        case Key::PageUp: return PageUp;
        case Key::PageDown: return PageDown;
        case Key::Left: return ArrowLeft;
        case Key::Right: return ArrowRight;
        case Key::Up: return ArrowUp;
        case Key::Down: return ArrowDown;
        case Key::PrintScreen: return PrintScreen;
        case Key::ScrollLock: return ScrollLock;
        case Key::Pause: return Pause;
        case Key::Menu: return ContextMenu;
        case Key::NumLock: return NumLock;
        case Key::KeypadDecimal: return NumpadDecimal;
        case Key::KeypadDivide: return NumpadDivide;
        case Key::KeypadMultiply: return NumpadMultiply;
        case Key::KeypadSubtract: return NumpadSubtract;
        case Key::KeypadAdd: return NumpadAdd;
        case Key::KeypadEnter: return NumpadEnter;
        default: break;
    }
    if (e.key >= Key::F1 && e.key <= Key::F12) return Code(F1 + (int(e.key) - int(Key::F1)));
    if (e.key >= Key::Keypad0 && e.key <= Key::Keypad9) return Code(Numpad0 + (int(e.key) - int(Key::Keypad0)));
    return None;
}

// the text a key types (Unity's inputString: '\b' Backspace, '\n' Enter)
const char* keyText(const inputdeck::Event& e, char* one) {
    if (e.modifiers & (inputdeck::Ctrl | inputdeck::Alt | inputdeck::Super)) return "";
    switch (e.key) {
        case Key::Character: one[0] = e.character; one[1] = 0; return one;
        case Key::Space: return " ";
        case Key::Enter: case Key::KeypadEnter: return "\n";
        case Key::Backspace: return "\b";
        case Key::KeypadDecimal: return ".";
        case Key::KeypadDivide: return "/";
        case Key::KeypadMultiply: return "*";
        case Key::KeypadSubtract: return "-";
        case Key::KeypadAdd: return "+";
        default: break;
    }
    if (e.key >= Key::Keypad0 && e.key <= Key::Keypad9) {
        one[0] = char('0' + (int(e.key) - int(Key::Keypad0)));
        one[1] = 0;
        return one;
    }
    return "";
}

// inputdeck::Canvas over an RGBA8 image (opaque pixels)
class RgbaCanvas final : public inputdeck::Canvas {
public:
    RgbaCanvas(Image& img, const uint8_t* glyphs, int first, int count) : img_(img), glyphs_(glyphs), first_(first), count_(count) {}
    void fill(inputdeck::Rect a, inputdeck::Color c) override {
        int x0 = a.x < 0 ? 0 : a.x, y0 = a.y < 0 ? 0 : a.y;
        int x1 = a.x + a.width > img_.width ? img_.width : a.x + a.width, y1 = a.y + a.height > img_.height ? img_.height : a.y + a.height;
        for (int y = y0; y < y1; y++)
            for (int x = x0; x < x1; x++) put(x, y, c);
    }
    void text(int x, int y, std::string_view s, inputdeck::Color c) override {
        for (unsigned char ch : s) {
            int i = ch - first_;
            if (glyphs_ && i >= 0 && i < count_) {
                const uint8_t* g = glyphs_ + i * 8;
                for (int r = 0; r < 8; r++)
                    for (int k = 0; k < 8; k++)
                        if (g[r] & (0x80 >> k)) put(x + k, y + r, c);
            } else if (!glyphs_ && ch != ' ') {
                // no font (host tests): a box per character
                for (int k = 1; k < 7; k++) { put(x + k, y + 1, c); put(x + k, y + 6, c); put(x + 1, y + k, c); put(x + 6, y + k, c); }
            }
            x += 8;
        }
    }
    void put(int x, int y, uint32_t c, uint8_t a = 255) {
        if (x < 0 || y < 0 || x >= img_.width || y >= img_.height) return;
        uint8_t* p = &img_.rgba[(size_t)(y * img_.width + x) * 4];
        p[0] = (uint8_t)(c >> 16);
        p[1] = (uint8_t)(c >> 8);
        p[2] = (uint8_t)c;
        p[3] = a;
    }

private:
    Image& img_;
    const uint8_t* glyphs_;
    int first_, count_;
};

}  // namespace

Code codeFromName(const char* n) {
    if (!n || !*n) return None;
    for (int i = 1; i < CodeCount; i++)
        if (ieq(n, kNames[i])) return Code(i);
    // Unity KeyCode names
    if (!n[1] && isalpha((unsigned char)n[0])) return Code(KeyA + (tolower((unsigned char)n[0]) - 'a'));
    if (!strncmp(n, "Alpha", 5) && n[5] >= '0' && n[5] <= '9' && !n[6]) return Code(Digit0 + (n[5] - '0'));
    if (!strncmp(n, "Keypad", 6) && n[6] >= '0' && n[6] <= '9' && !n[7]) return Code(Numpad0 + (n[6] - '0'));
    struct Alias { const char* name; Code code; };
    static const Alias aliases[] = {
        {"Return", Enter}, {"UpArrow", ArrowUp}, {"DownArrow", ArrowDown}, {"LeftArrow", ArrowLeft}, {"RightArrow", ArrowRight},
        {"LeftShift", ShiftLeft}, {"RightShift", ShiftLeft}, {"ShiftRight", ShiftLeft}, {"LeftControl", ControlLeft},
        {"RightControl", ControlLeft}, {"ControlRight", ControlLeft}, {"LeftAlt", AltLeft}, {"RightAlt", AltLeft}, {"AltRight", AltLeft},
        {"LeftCommand", MetaLeft}, {"RightCommand", MetaLeft}, {"LeftWindows", MetaLeft}, {"MetaRight", MetaLeft},
        {"BackQuote", Backquote}, {"Equals", Equal}, {"LeftBracket", BracketLeft}, {"RightBracket", BracketRight},
        {"KeypadPeriod", NumpadDecimal}, {"KeypadDivide", NumpadDivide}, {"KeypadMultiply", NumpadMultiply},
        {"KeypadMinus", NumpadSubtract}, {"KeypadPlus", NumpadAdd}, {"KeypadEnter", NumpadEnter}, {"Numlock", NumLock},
        {"Print", PrintScreen}, {"Menu", ContextMenu}, {"Escape", Escape}, {"Esc", Escape},
    };
    for (const Alias& a : aliases)
        if (ieq(n, a.name)) return a.code;
    return None;
}

const char* codeName(Code c) { return c < CodeCount ? kNames[c] : ""; }

Overlay::Overlay() {
    tab_.width = tab_.height = TabImage;
    tab_.rgba.assign((size_t)TabImage * TabImage * 4, 0);
    panelImg_.width = ScreenW;
    panelImg_.height = ScreenH;
    panelImg_.rgba.assign((size_t)ScreenW * ScreenH * 4, 255);
#ifdef __3DS__
    if (PrintConsole* c = consoleGetDefault()) setFont((const uint8_t*)c->font.gfx, c->font.asciiOffset, c->font.numChars);
#endif
    placeTab();
}

void Overlay::setFont(const uint8_t* glyphs, int first, int count) {
    glyphs_ = glyphs;
    glyphFirst_ = first;
    glyphCount_ = count;
}

bool Overlay::anyHeld() const {
    for (int i = 1; i < CodeCount; i++)
        if (held_[i]) return true;
    return false;
}
bool Overlay::anyPressed() const {
    for (int i = 1; i < CodeCount; i++)
        if (held_[i] && !prev_[i]) return true;
    return false;
}

// ---------------------------------------------------------------- the tab

float Overlay::tabPosition() const {
    // clockwise from the top-left corner: top, right, bottom (right to left), left (bottom to top)
    switch (edge_) {
        case 0: return (float)center_;
        case 1: return (float)(ScreenW + center_);
        case 2: return (float)(ScreenW + ScreenH + (ScreenW - center_));
        default: return (float)(2 * ScreenW + ScreenH + (ScreenH - center_));
    }
}

void Overlay::setTabPosition(float along) {
    const float per = 2.0f * (ScreenW + ScreenH);
    while (along < 0) along += per;
    while (along >= per) along -= per;
    int a = (int)along;
    if (a < ScreenW) { edge_ = 0; center_ = a; }
    else if (a < ScreenW + ScreenH) { edge_ = 1; center_ = a - ScreenW; }
    else if (a < 2 * ScreenW + ScreenH) { edge_ = 2; center_ = ScreenW - (a - ScreenW - ScreenH); }
    else { edge_ = 3; center_ = ScreenH - (a - 2 * ScreenW - ScreenH); }
    placeTab();
}

void Overlay::moveTab(int x, int y) {
    int d[4] = {y, ScreenW - 1 - x, ScreenH - 1 - y, x};
    int e = 0;
    for (int i = 1; i < 4; i++)
        if (d[i] < d[e]) e = i;
    edge_ = e;
    center_ = (e == 0 || e == 2) ? x : y;
    placeTab();
}

void Overlay::placeTab() {
    const bool horizontal = edge_ == 0 || edge_ == 2;
    const int len = horizontal ? ScreenW : ScreenH;
    if (center_ < TabLong / 2) center_ = TabLong / 2;
    if (center_ > len - TabLong / 2) center_ = len - TabLong / 2;
    if (horizontal) {
        tabX_ = center_ - TabImage / 2;
        tabY_ = edge_ == 0 ? 0 : ScreenH - TabImage;
    } else {
        tabX_ = edge_ == 3 ? 0 : ScreenW - TabImage;
        tabY_ = center_ - TabImage / 2;
    }
    drawTab();
}

// the tab's rectangle inside its image
static void tabRect(int edge, int& x, int& y, int& w, int& h) {
    const bool horizontal = edge == 0 || edge == 2;
    w = horizontal ? TabLong : TabThick;
    h = horizontal ? TabThick : TabLong;
    x = edge == 1 ? TabImage - TabThick : 0;
    y = edge == 2 ? TabImage - TabThick : 0;
}

void Overlay::drawTab() {
    std::fill(tab_.rgba.begin(), tab_.rgba.end(), 0);
    RgbaCanvas c(tab_, nullptr, 0, 0);
    int x, y, w, h;
    tabRect(edge_, x, y, w, h);
    const bool hot = open_ || tabTouch_;
    // rounded body: rim, then fill (corner pixels left transparent)
    for (int j = 0; j < h; j++)
        for (int i = 0; i < w; i++) {
            const bool cornerX = i == 0 || i == w - 1, cornerY = j == 0 || j == h - 1;
            if (cornerX && cornerY) continue;
            const bool rim = cornerX || cornerY || ((i == 1 || i == w - 2) && (j == 1 || j == h - 2));
            c.put(x + i, y + j, rim ? (hot ? 0x85f8fa : ColRim) : (hot ? ColActive : ColSurface), 235);
        }
    // keyboard icon (16 x 10): outline, two rows of keys, space bar
    const int ix = x + (w - 16) / 2, iy = y + (h - 10) / 2;
    for (int i = 0; i < 16; i++) { c.put(ix + i, iy, ColLight); c.put(ix + i, iy + 9, ColLight); }
    for (int j = 0; j < 10; j++) { c.put(ix, iy + j, ColLight); c.put(ix + 15, iy + j, ColLight); }
    for (int k = 0; k < 6; k++) {
        c.put(ix + 2 + k * 2, iy + 2, ColLight);
        c.put(ix + 3 + k * 2, iy + 4, ColLight);
    }
    for (int i = 4; i < 12; i++) c.put(ix + i, iy + 7, ColLight);
    tabVersion_++;
}

// ---------------------------------------------------------------- frame

void Overlay::setOpen(bool open) {
    if (open == open_) return;
    open_ = open;
    panel_.cancel();
    if (!open) releaseAll();
    drawTab();
}

void Overlay::releaseAll() {
    memset(held_, 0, sizeof held_);
    memset(pulse_, 0, sizeof pulse_);
    mouseHeld_ = 0;
    clickPulse_ = 0;
    dragging_ = false;
}

void Overlay::addKey(const inputdeck::Event& e, bool fromRelease) {
    bool shift = false;
    Code c = keyCode(e, shift);
    if (fromRelease) {
        events_.push_back(e);
        char one[2];
        typed_ += keyText(e, one);
        // a key that was never seen held (a tap shorter than a frame, Backspace repeats): pressed for one frame
        if (c && !prev_[c]) pulse_[c] = true;
    }
    if (!c) return;
    held_[c] = true;
    unsigned m = e.modifiers;
    if (shift || (m & inputdeck::Shift)) held_[ShiftLeft] = true;
    if (m & inputdeck::Ctrl) held_[ControlLeft] = true;
    if (m & inputdeck::Alt) held_[AltLeft] = true;
    if (m & inputdeck::Super) held_[MetaLeft] = true;
}

bool Overlay::update(bool touching, int x, int y, uint64_t timeMs, bool holdTouchpad) {
    memcpy(prev_, held_, sizeof held_);
    memset(held_, 0, sizeof held_);
    typed_.clear();
    events_.clear();
    mouseDx_ = mouseDy_ = scrollX_ = scrollY_ = 0;
    mousePrev_ = mouseHeld_;
    mouseHeld_ = dragging_ ? MouseLeft : 0;

    const bool began = touching && !touching_;
    touching_ = touching;
    if (began) {
        int tx, ty, tw, th;
        tabRect(edge_, tx, ty, tw, th);
        tx += tabX_;
        ty += tabY_;
        // a little slop around the tab: it is small for a finger
        if (x >= tx - 4 && x < tx + tw + 4 && y >= ty - 4 && y < ty + th + 4) {
            tabTouch_ = true;
            tabDrag_ = false;
            downX_ = x;
            downY_ = y;
            drawTab();
        } else if (open_) panelTouch_ = true;
        else gameTouch_ = true;
    }
    bool consumed = tabTouch_ || panelTouch_;

    if (tabTouch_) {
        if (touching) {
            if (!tabDrag_ && std::abs(x - downX_) + std::abs(y - downY_) > DragSlop) tabDrag_ = true;
            if (tabDrag_) moveTab(x, y);
        } else {
            tabTouch_ = false;
            if (!tabDrag_) setOpen(!open_);
            else drawTab();
        }
    }

    if (open_) {
        // the panel sees only its own touches (and their release)
        const bool feed = panelTouch_ && touching;
        inputdeck::Event e = panel_.update({x, y, timeMs, feed, holdTouchpad});
        switch (e.type) {
            case EventType::Key: addKey(e, true); break;
            case EventType::Move: case EventType::DragMove: mouseDx_ += e.dx; mouseDy_ += e.dy; break;
            case EventType::Click: case EventType::DoubleClick: clickPulse_ |= MouseLeft; break;
            case EventType::RightClick: clickPulse_ |= MouseRight; break;
            case EventType::MiddleClick: clickPulse_ |= MouseMiddle; break;
            case EventType::Scroll: scrollX_ += e.dx; scrollY_ += e.dy; break;
            case EventType::DragStart: dragging_ = true; mouseHeld_ |= MouseLeft; break;
            case EventType::DragEnd: dragging_ = false; mouseHeld_ &= (uint8_t)~MouseLeft; break;
            default: break;
        }
        inputdeck::Event h = panel_.held();
        if (h.type == EventType::Key) addKey(h, false);
    }
    // one-frame presses (keys released before a frame saw them held, touchpad clicks): held now, released next frame
    for (int i = 1; i < CodeCount; i++)
        if (pulse_[i]) {
            if (prev_[i] && !held_[i]) pulse_[i] = false;  // shown last frame: now released
            else held_[i] = true;
        }
    if (clickPulse_) {
        // a click that was shown last frame is released now
        uint8_t shown = clickPulse_ & mousePrev_;
        clickPulse_ &= (uint8_t)~shown;
        mouseHeld_ |= clickPulse_;
    }

    if (!touching) {
        panelTouch_ = false;
        gameTouch_ = false;
    }
    return consumed;
}

const Image& Overlay::panelImage() {
    if (panel_.needsDraw() || !panelVersion_) {
        RgbaCanvas c(panelImg_, glyphs_, glyphFirst_, glyphCount_);
        panel_.draw(c);
        panelVersion_++;
    }
    return panelImg_;
}

}  // namespace keydeck
}  // namespace dsk
