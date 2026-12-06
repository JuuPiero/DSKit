// DSKit - KeyDeck overlay (see dsk/keydeck.h).
#include "dsk/keydeck.h"
#include <inputdeck/telex.h>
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
    RgbaCanvas(Image& img, const Font& font) : img_(img), glyphs_(font.glyphs), first_(font.first), count_(font.count) {}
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
    font_ = defaultFont();
    placeTab();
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
    RgbaCanvas c(tab_, Font());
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
        RgbaCanvas c(panelImg_, font_);
        panel_.draw(c);
        panelVersion_++;
    }
    return panelImg_;
}

// ---------------------------------------------------------------- text

Font defaultFont() {
    Font f;
#ifdef __3DS__
    if (PrintConsole* c = consoleGetDefault()) {
        f.glyphs = (const uint8_t*)c->font.gfx;
        f.first = c->font.asciiOffset;
        f.count = c->font.numChars;
    }
#endif
    return f;
}

namespace {

// the UTF-8 code point at s[i] (advances i); invalid bytes = U+FFFD
uint32_t nextCodePoint(std::string_view s, size_t& i) {
    unsigned char c = (unsigned char)s[i++];
    if (c < 0x80) return c;
    int extra = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC0 ? 1 : -1;
    if (extra < 0) return 0xFFFD;
    uint32_t cp = c & (0x3F >> extra);
    for (int k = 0; k < extra; k++) {
        if (i >= s.size() || ((unsigned char)s[i] & 0xC0) != 0x80) return 0xFFFD;
        cp = (cp << 6) | ((unsigned char)s[i++] & 0x3F);
    }
    return cp;
}

bool continuation(char c) { return ((unsigned char)c & 0xC0) == 0x80; }
size_t prevBoundary(const std::string& s, size_t i) {
    if (!i) return 0;
    i--;
    while (i > 0 && continuation(s[i])) i--;
    return i;
}
size_t nextBoundary(const std::string& s, size_t i) {
    if (i >= s.size()) return s.size();
    i++;
    while (i < s.size() && continuation(s[i])) i++;
    return i;
}

// a Latin letter with marks: base glyph, shape (1 circumflex, 2 breve, 3 horn, 4 stroke), tone (1 grave,
// 2 acute, 3 hook above, 4 tilde, 5 dot below) — generated from Unicode NFD
struct Marked { uint16_t cp; char base; uint8_t shape, tone; };
const Marked kMarked[] = {
    {0xC0, 'A', 0, 1}, {0xC1, 'A', 0, 2}, {0xC2, 'A', 1, 0}, {0xC3, 'A', 0, 4}, {0xC8, 'E', 0, 1}, {0xC9, 'E', 0, 2},
    {0xCA, 'E', 1, 0}, {0xCC, 'I', 0, 1}, {0xCD, 'I', 0, 2}, {0xCE, 'I', 1, 0}, {0xD2, 'O', 0, 1}, {0xD3, 'O', 0, 2},
    {0xD4, 'O', 1, 0}, {0xD5, 'O', 0, 4}, {0xD9, 'U', 0, 1}, {0xDA, 'U', 0, 2}, {0xDB, 'U', 1, 0}, {0xDD, 'Y', 0, 2},
    {0xE0, 'a', 0, 1}, {0xE1, 'a', 0, 2}, {0xE2, 'a', 1, 0}, {0xE3, 'a', 0, 4}, {0xE8, 'e', 0, 1}, {0xE9, 'e', 0, 2},
    {0xEA, 'e', 1, 0}, {0xEC, 'i', 0, 1}, {0xED, 'i', 0, 2}, {0xEE, 'i', 1, 0}, {0xF2, 'o', 0, 1}, {0xF3, 'o', 0, 2},
    {0xF4, 'o', 1, 0}, {0xF5, 'o', 0, 4}, {0xF9, 'u', 0, 1}, {0xFA, 'u', 0, 2}, {0xFB, 'u', 1, 0}, {0xFD, 'y', 0, 2},
    {0x102, 'A', 2, 0}, {0x103, 'a', 2, 0}, {0x114, 'E', 2, 0}, {0x115, 'e', 2, 0}, {0x128, 'I', 0, 4}, {0x129, 'i', 0, 4},
    {0x12C, 'I', 2, 0}, {0x12D, 'i', 2, 0}, {0x14E, 'O', 2, 0}, {0x14F, 'o', 2, 0}, {0x168, 'U', 0, 4}, {0x169, 'u', 0, 4},
    {0x16C, 'U', 2, 0}, {0x16D, 'u', 2, 0}, {0x176, 'Y', 1, 0}, {0x177, 'y', 1, 0}, {0x1A0, 'O', 3, 0}, {0x1A1, 'o', 3, 0},
    {0x1AF, 'U', 3, 0}, {0x1B0, 'u', 3, 0},
    {0x1EA0, 'A', 0, 5}, {0x1EA1, 'a', 0, 5}, {0x1EA2, 'A', 0, 3}, {0x1EA3, 'a', 0, 3}, {0x1EA4, 'A', 1, 2}, {0x1EA5, 'a', 1, 2},
    {0x1EA6, 'A', 1, 1}, {0x1EA7, 'a', 1, 1}, {0x1EA8, 'A', 1, 3}, {0x1EA9, 'a', 1, 3}, {0x1EAA, 'A', 1, 4}, {0x1EAB, 'a', 1, 4},
    {0x1EAC, 'A', 1, 5}, {0x1EAD, 'a', 1, 5}, {0x1EAE, 'A', 2, 2}, {0x1EAF, 'a', 2, 2}, {0x1EB0, 'A', 2, 1}, {0x1EB1, 'a', 2, 1},
    {0x1EB2, 'A', 2, 3}, {0x1EB3, 'a', 2, 3}, {0x1EB4, 'A', 2, 4}, {0x1EB5, 'a', 2, 4}, {0x1EB6, 'A', 2, 5}, {0x1EB7, 'a', 2, 5},
    {0x1EB8, 'E', 0, 5}, {0x1EB9, 'e', 0, 5}, {0x1EBA, 'E', 0, 3}, {0x1EBB, 'e', 0, 3}, {0x1EBC, 'E', 0, 4}, {0x1EBD, 'e', 0, 4},
    {0x1EBE, 'E', 1, 2}, {0x1EBF, 'e', 1, 2}, {0x1EC0, 'E', 1, 1}, {0x1EC1, 'e', 1, 1}, {0x1EC2, 'E', 1, 3}, {0x1EC3, 'e', 1, 3},
    {0x1EC4, 'E', 1, 4}, {0x1EC5, 'e', 1, 4}, {0x1EC6, 'E', 1, 5}, {0x1EC7, 'e', 1, 5}, {0x1EC8, 'I', 0, 3}, {0x1EC9, 'i', 0, 3},
    {0x1ECA, 'I', 0, 5}, {0x1ECB, 'i', 0, 5}, {0x1ECC, 'O', 0, 5}, {0x1ECD, 'o', 0, 5}, {0x1ECE, 'O', 0, 3}, {0x1ECF, 'o', 0, 3},
    {0x1ED0, 'O', 1, 2}, {0x1ED1, 'o', 1, 2}, {0x1ED2, 'O', 1, 1}, {0x1ED3, 'o', 1, 1}, {0x1ED4, 'O', 1, 3}, {0x1ED5, 'o', 1, 3},
    {0x1ED6, 'O', 1, 4}, {0x1ED7, 'o', 1, 4}, {0x1ED8, 'O', 1, 5}, {0x1ED9, 'o', 1, 5}, {0x1EDA, 'O', 3, 2}, {0x1EDB, 'o', 3, 2},
    {0x1EDC, 'O', 3, 1}, {0x1EDD, 'o', 3, 1}, {0x1EDE, 'O', 3, 3}, {0x1EDF, 'o', 3, 3}, {0x1EE0, 'O', 3, 4}, {0x1EE1, 'o', 3, 4},
    {0x1EE2, 'O', 3, 5}, {0x1EE3, 'o', 3, 5}, {0x1EE4, 'U', 0, 5}, {0x1EE5, 'u', 0, 5}, {0x1EE6, 'U', 0, 3}, {0x1EE7, 'u', 0, 3},
    {0x1EE8, 'U', 3, 2}, {0x1EE9, 'u', 3, 2}, {0x1EEA, 'U', 3, 1}, {0x1EEB, 'u', 3, 1}, {0x1EEC, 'U', 3, 3}, {0x1EED, 'u', 3, 3},
    {0x1EEE, 'U', 3, 4}, {0x1EEF, 'u', 3, 4}, {0x1EF0, 'U', 3, 5}, {0x1EF1, 'u', 3, 5}, {0x1EF2, 'Y', 0, 1}, {0x1EF3, 'y', 0, 1},
    {0x1EF4, 'Y', 0, 5}, {0x1EF5, 'y', 0, 5}, {0x1EF6, 'Y', 0, 3}, {0x1EF7, 'y', 0, 3}, {0x1EF8, 'Y', 0, 4}, {0x1EF9, 'y', 0, 4},
    {0x110, 'D', 4, 0}, {0x111, 'd', 4, 0},
};

const Marked* marked(uint32_t cp) {
    for (const Marked& m : kMarked)
        if (m.cp == cp) return &m;
    return nullptr;
}

struct Pen {
    Image& img;
    uint32_t rgb;
    void put(int x, int y) const {
        if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
        uint8_t* p = &img.rgba[(size_t)(y * img.width + x) * 4];
        p[0] = (uint8_t)(rgb >> 16);
        p[1] = (uint8_t)(rgb >> 8);
        p[2] = (uint8_t)rgb;
        p[3] = 255;
    }
    // a small mark: up to 3 rows of up to 3 x offsets (-1 = none)
    void mark(int x, int y, const int (&rows)[3][3]) const {
        for (int r = 0; r < 3; r++)
            for (int k = 0; k < 3; k++)
                if (rows[r][k] >= 0) put(x + rows[r][k], y + r);
    }
};

// an ASCII glyph with its 8x8 box at (x, y); top / bottom = its first / last rows with pixels
void glyph(const Pen& pen, int x, int y, unsigned char ch, const Font& font, int& top, int& bottom) {
    top = 8;
    bottom = -1;
    int i = ch - font.first;
    if (font.glyphs && i >= 0 && i < font.count) {
        const uint8_t* g = font.glyphs + i * 8;
        for (int r = 0; r < 8; r++) {
            if (g[r]) {
                if (r < top) top = r;
                bottom = r;
            }
            for (int k = 0; k < 8; k++)
                if (g[r] & (0x80 >> k)) pen.put(x + k, y + r);
        }
    } else if (!font.glyphs && ch != ' ') {
        // no font (host tests): a box, a smaller one for lower case letters
        int t = (ch >= 'a' && ch <= 'z') ? 3 : 1;
        for (int k = 1; k < 7; k++) { pen.put(x + k, y + t); pen.put(x + k, y + 6); }
        for (int k = t; k < 7; k++) { pen.put(x + 1, y + k); pen.put(x + 6, y + k); }
        top = t;
        bottom = 6;
    }
    if (bottom < 0) { top = 1; bottom = 6; }
}

void drawCodePoint(const Pen& pen, int x, int y, uint32_t cp, const Font& font) {
    const int gy = y + GlyphTop;
    int top, bottom;
    if (cp >= 32 && cp < 127) {
        glyph(pen, x, gy, (unsigned char)cp, font, top, bottom);
        return;
    }
    const Marked* m = marked(cp);
    if (!m) {
        glyph(pen, x, gy, '?', font, top, bottom);
        return;
    }
    glyph(pen, x, gy, (unsigned char)m->base, font, top, bottom);
    const int t = gy + top;  // first row of the base glyph
    int above = t - 1;       // marks stack upwards from the row above it
    static const int kCirc[3][3] = {{3, 4, -1}, {2, 5, -1}, {-1, -1, -1}};
    static const int kBreve[3][3] = {{2, 5, -1}, {3, 4, -1}, {-1, -1, -1}};
    static const int kHorn[3][3] = {{7, -1, -1}, {6, -1, -1}, {-1, -1, -1}};
    static const int kGrave[3][3] = {{3, -1, -1}, {4, -1, -1}, {-1, -1, -1}};
    static const int kAcute[3][3] = {{4, -1, -1}, {3, -1, -1}, {-1, -1, -1}};
    static const int kHook[3][3] = {{3, 4, -1}, {5, -1, -1}, {4, -1, -1}};
    static const int kTilde[3][3] = {{3, 4, 6}, {2, 5, -1}, {-1, -1, -1}};
    static const int kDot[3][3] = {{3, 4, -1}, {-1, -1, -1}, {-1, -1, -1}};
    switch (m->shape) {
        case 1: pen.mark(x, above - 2, kCirc); above -= 3; break;
        case 2: pen.mark(x, above - 2, kBreve); above -= 3; break;
        case 3: pen.mark(x, t - 1, kHorn); break;  // top right of the letter
        case 4: {                                   // stroke: Đ through the middle of the stem, đ across the ascender
            const bool upper = m->base == 'D';
            const int row = upper ? gy + (top + bottom) / 2 : t + 1;
            for (int k = upper ? 0 : 3; k <= (upper ? 3 : 7); k++) pen.put(x + k, row);
            break;
        }
        default: break;
    }
    switch (m->tone) {
        case 1: pen.mark(x, above - 1, kGrave); break;
        case 2: pen.mark(x, above - 1, kAcute); break;
        case 3: pen.mark(x, above - 2, kHook); break;
        case 4: pen.mark(x, above - 1, kTilde); break;
        case 5: pen.mark(x, gy + bottom + 2, kDot); break;
        default: break;
    }
}

}  // namespace

size_t codePoints(std::string_view s) {
    size_t n = 0;
    for (char c : s)
        if (!continuation(c)) n++;
    return n;
}

void drawText(Image& img, int x, int y, std::string_view s, uint32_t rgb, const Font& font) {
    Pen pen{img, rgb};
    for (size_t i = 0; i < s.size();) {
        drawCodePoint(pen, x, y, nextCodePoint(s, i), font);
        x += CharW;
    }
}

// ---------------------------------------------------------------- TextEdit

unsigned TextEdit::apply(const Overlay& o) {
    unsigned r = 0;
    for (const inputdeck::Event& e : o.events()) {
        r |= key(e, o.vietnamese());
        if (r & (Submitted | Cancelled)) break;
    }
    return r;
}

unsigned TextEdit::key(const inputdeck::Event& e, bool vietnamese) {
    if (e.type != EventType::Key) return 0;
    if (caret > text.size()) caret = text.size();
    auto lineStart = [&](size_t i) {
        while (i > 0 && text[i - 1] != '\n') i--;
        return i;
    };
    auto lineEnd = [&](size_t i) {
        while (i < text.size() && text[i] != '\n') i++;
        return i;
    };
    const size_t before = caret;
    auto moved = [&]() -> unsigned { return caret != before ? Moved : 0; };
    switch (e.key) {
        case Key::Left: caret = prevBoundary(text, caret); return moved();
        case Key::Right: caret = nextBoundary(text, caret); return moved();
        case Key::Home: caret = lineStart(caret); return moved();
        case Key::End: caret = lineEnd(caret); return moved();
        case Key::Up: case Key::Down: {
            // the same column (code points) on the line above / below
            const size_t start = lineStart(caret);
            size_t col = codePoints(std::string_view(text).substr(start, caret - start));
            size_t target;
            if (e.key == Key::Up) {
                if (!start) { caret = 0; return moved(); }
                target = lineStart(start - 1);
            } else {
                const size_t end = lineEnd(caret);
                if (end >= text.size()) { caret = text.size(); return moved(); }
                target = end + 1;
            }
            const size_t end = lineEnd(target);
            caret = target;
            while (col-- && caret < end) caret = nextBoundary(text, caret);
            return moved();
        }
        case Key::Backspace: {
            if (!caret) return 0;
            const size_t p = prevBoundary(text, caret);
            text.erase(p, caret - p);
            caret = p;
            return Changed;
        }
        case Key::Delete:
            if (caret >= text.size()) return 0;
            text.erase(caret, nextBoundary(text, caret) - caret);
            return Changed;
        case Key::Escape: return Cancelled;
        case Key::Enter: case Key::KeypadEnter:
            if (!multiline) return Submitted;
            if (limit > 0 && (int)codePoints(text) >= limit) return 0;
            text.insert(caret++, 1, '\n');
            return Changed;
        default: break;
    }
    char one[2];
    const char* t = keyText(e, one);  // "" for shortcuts (Ctrl / Alt / Super latched) and non-text keys
    if (!t[0] || t[1] || (unsigned char)t[0] < 32) return 0;
    const char c = t[0];
    if (accept && !accept(text, caret, c, user)) return 0;
    const std::string saved = text;
    const size_t savedCaret = caret;
    size_t start = 0;
    std::string repl;
    if (vietnamese && inputdeck::telex(std::string_view(text).substr(0, caret), c, start, repl)) {
        text.replace(start, caret - start, repl);
        caret = start + repl.size();
    } else {
        text.insert(caret, 1, c);
        caret++;
    }
    if (limit > 0 && (int)codePoints(text) > limit) {
        text = saved;
        caret = savedCaret;
        return 0;
    }
    return Changed;
}

// ---------------------------------------------------------------- PromptBox

PromptBox::PromptBox() : font_(defaultFont()) {
    img_.width = Width;
    img_.height = Height;
    img_.rgba.assign((size_t)Width * Height * 4, 0);
}

void PromptBox::set(std::string_view hint, const TextEdit& e, bool password) {
    if (version_ > 1 && hint == hint_ && e.text == text_ && e.caret == caret_ && password == password_) return;
    hint_ = std::string(hint);
    text_ = e.text;
    caret_ = e.caret;
    password_ = password;
    draw(e);
}

void PromptBox::draw(const TextEdit& e) {
    RgbaCanvas c(img_, Font());
    c.fill({0, 0, Width, Height}, ColRim);
    c.fill({1, 1, Width - 2, Height - 2}, ColSurface);
    const int fx = 6, fy = 22, fw = Width - 12, fh = LineH + 2;
    c.fill({fx, fy, fw, fh}, 0x0e1621);
    // hint (one line, cut to the box)
    const std::string_view hint = hint_;
    const size_t maxHint = (size_t)(Width - 12) / CharW;
    size_t cut = 0, n = 0;
    while (cut < hint.size() && n < maxHint) {
        nextCodePoint(hint, cut);
        n++;
    }
    drawText(img_, 6, 0, hint.substr(0, cut), 0x8fa6bb, font_);
    // the caret's line, scrolled to keep the caret visible
    const size_t caret = e.caret > e.text.size() ? e.text.size() : e.caret;
    size_t ls = caret, le = caret;
    while (ls > 0 && e.text[ls - 1] != '\n') ls--;
    while (le < e.text.size() && e.text[le] != '\n') le++;
    const std::string_view line = std::string_view(e.text).substr(ls, le - ls);
    const size_t col = codePoints(line.substr(0, caret - ls)), cols = (size_t)(fw - 8) / CharW;
    if (col < scroll_) scroll_ = col;
    if (col >= scroll_ + cols) scroll_ = col - cols + 1;
    std::string shown;
    size_t i = 0;
    n = 0;
    while (i < line.size() && n < scroll_ + cols) {
        const size_t s = i;
        nextCodePoint(line, i);
        if (n++ >= scroll_) {
            if (password_) shown += '*';
            else shown.append(line.substr(s, i - s));
        }
    }
    const int tx = fx + 4, ty = fy + 1 - (GlyphTop - 4);
    drawText(img_, tx, ty, shown, ColLight, font_);
    // the caret: a bar between two characters
    c.fill({tx + (int)(col - scroll_) * CharW - 1, fy + 2, 1, fh - 4}, 0x85f8fa);
    version_++;
}

}  // namespace keydeck
}  // namespace dsk
