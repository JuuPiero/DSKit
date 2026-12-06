// Host test of dsk::keydeck::Overlay (needs the InputDeck3DS checkout next to DSKit), from the DSKit folder:
//   g++ -std=gnu++17 -Wall -Inative/include -I../InputDeck3DS/include native/src/keydeck.cpp
//       ../InputDeck3DS/source/panel.cpp ../InputDeck3DS/source/framebuffer.cpp ../InputDeck3DS/source/telex.cpp
//       tests/keydeck_test.cpp -o keydeck_test && ./keydeck_test
#include <cstdio>
#include <cstdlib>
#include "dsk/keydeck.h"

using namespace dsk::keydeck;

static void check(bool ok, const char* what) {
    if (!ok) {
        std::fprintf(stderr, "failed: %s\n", what);
        std::exit(1);
    }
}

int main() {
    Overlay o;
    uint64_t t = 0;
    auto frame = [&](bool touching, int x = 0, int y = 0) { t += 16; return o.update(touching, x, y, t); };
    auto tabCenter = [&](int& x, int& y) { x = o.tabX() + 18; y = o.tabY() + 18 + (o.tabY() > 100 ? 7 : -7); };

    // closed: game touches pass through, the tab opens the panel
    check(!frame(true, 100, 100), "closed panel: touches belong to the game");
    check(!frame(false), "release");
    int tx, ty;
    tabCenter(tx, ty);
    check(frame(true, tx, ty), "tab touch is consumed");
    check(frame(false, tx, ty) && o.isOpen(), "tap on the tab opens the panel");

    // held key: 'w' on the qwerty row (InputDeck3DS layout: row y 82, 'q' at x 48)
    frame(true, 69, 90);
    check(o.held(KeyW) && o.pressed(KeyW), "W held while touched");
    frame(true, 69, 90);
    check(o.held(KeyW) && !o.pressed(KeyW), "W still held");
    frame(false);
    check(o.typed() == "w", "release types the character");
    frame(false);
    check(!o.held(KeyW) && o.released(KeyW), "W released");

    // Shift latch: SHIFT then 'q' -> Q with ShiftLeft held
    frame(true, 22, 157);
    frame(false);
    frame(false);
    frame(true, 48, 90);
    check(o.held(KeyQ) && o.held(ShiftLeft), "shift held with the latched key");
    frame(false);
    check(o.typed() == "Q", "shifted character");
    frame(false);

    // a tap shorter than a frame still gives a one-frame press
    o.update(true, 48, 90, t += 1);
    o.update(false, 48, 90, t += 1);
    frame(false);
    check(!o.held(KeyQ), "short tap released after its frame");

    // touchpad: switch to TOUCHPAD, move and click
    frame(true, 150, 20);
    frame(false);
    frame(true, 150, 120);
    frame(true, 160, 124);
    check(o.mouseDx() == 10 && o.mouseDy() == 4, "touchpad movement");
    frame(false);
    frame(true, 150, 120);
    frame(false);
    check(o.mouseDown() & MouseLeft, "tap clicks");
    frame(false);
    check(o.mouseUp() & MouseLeft, "click released next frame");

    // drag the tab to the left edge, then close
    tabCenter(tx, ty);
    frame(true, tx, ty);
    frame(true, 2, 120);
    check(o.tabX() == 0 && o.tabY() == 120 - 18, "tab dragged to the left edge");
    frame(false);
    check(o.isOpen(), "dragging does not toggle");
    float pos = o.tabPosition();
    Overlay o2;
    o2.setTabPosition(pos);
    check(o2.tabX() == o.tabX() && o2.tabY() == o.tabY(), "tab position round trip");
    tabCenter(tx, ty);
    tx = 11;
    frame(true, tx, ty);
    frame(false);
    check(!o.isOpen(), "tap closes");

    // names
    check(codeFromName("W") == KeyW && codeFromName("KeyW") == KeyW && codeFromName("Alpha1") == Digit1, "names");
    check(codeFromName("Return") == Enter && codeFromName("LeftShift") == ShiftLeft && codeFromName("UpArrow") == ArrowUp, "Unity names");
    check(o.panelImage().width == 320 && o.panelVersion() > 0 && o.tabImage().rgba.size() == 36 * 36 * 4, "images");

    // TextEdit: caret editing
    using inputdeck::Event;
    using inputdeck::EventType;
    using inputdeck::Key;
    auto ch = [](char c) { Event e; e.type = EventType::Key; e.key = Key::Character; e.character = c; return e; };
    auto k = [](Key key) { Event e; e.type = EventType::Key; e.key = key; return e; };
    TextEdit ed;
    ed.reset("hllo");
    ed.key(k(Key::Home), false);
    ed.key(k(Key::Right), false);
    check(ed.key(ch('e'), false) == TextEdit::Changed && ed.text == "hello" && ed.caret == 2, "insert at the caret");
    ed.key(k(Key::End), false);
    ed.key(k(Key::Backspace), false);
    check(ed.text == "hell" && ed.caret == 4, "backspace");
    ed.key(k(Key::Home), false);
    ed.key(k(Key::Delete), false);
    check(ed.text == "ell" && ed.caret == 0, "delete");
    check(ed.key(k(Key::Enter), false) == TextEdit::Submitted && ed.key(k(Key::Escape), false) == TextEdit::Cancelled, "enter / escape");
    // code points: "aé" + Left moves over the 2-byte é
    ed.reset("a\xC3\xA9");
    ed.key(k(Key::Left), false);
    check(ed.caret == 1, "left over a code point");
    // Telex at the caret: "viet" + caret after "vie" + 'e' -> "viêt"
    ed.reset("viet");
    ed.key(k(Key::Left), false);
    ed.key(ch('e'), true);
    check(ed.text == "vi\xC3\xAAt" && ed.caret == 4, "telex at the caret");
    // limit + filter
    ed.reset("ab");
    ed.limit = 2;
    check(ed.key(ch('c'), false) == 0 && ed.text == "ab", "character limit");
    ed.limit = 0;
    ed.accept = [](const std::string&, size_t, char c, void*) { return c >= '0' && c <= '9'; };
    check(ed.key(ch('x'), false) == 0 && ed.key(ch('5'), false) == TextEdit::Changed && ed.text == "ab5", "filter");
    ed.accept = nullptr;
    // multi-line: Enter inserts, Up / Down keep the column
    ed.multiline = true;
    ed.reset("abc");
    ed.key(k(Key::Enter), false);
    ed.key(ch('x'), false);
    ed.key(ch('y'), false);
    check(ed.text == "abc\nxy", "newline");
    ed.key(k(Key::Up), false);
    check(ed.caret == 2, "up keeps the column");
    ed.key(k(Key::Down), false);
    check(ed.caret == 6, "down keeps the column");

    // text drawing + prompt box
    check(codePoints("vi\xE1\xBB\x87t") == 4, "code points");
    Image img;
    img.width = 64;
    img.height = LineH;
    img.rgba.assign(64 * LineH * 4, 0);
    drawText(img, 0, 0, "\xE1\xBB\x87", 0xffffff, Font());  // ệ: box + circumflex + dot below
    int marks = 0;
    for (int y = 0; y < GlyphTop + 3; y++)
        for (int x = 0; x < 8; x++) marks += img.rgba[(y * 64 + x) * 4 + 3] != 0;
    check(marks >= 4, "Vietnamese marks drawn above the glyph");
    PromptBox box;
    ed.multiline = false;
    ed.reset("hello");
    box.set("Name", ed, false);
    uint32_t v = box.version();
    box.set("Name", ed, false);
    check(box.version() == v, "prompt repaints only on change");
    ed.key(k(Key::Left), false);
    box.set("Name", ed, false);
    check(box.version() != v && box.image().width == PromptBox::Width, "prompt follows the caret");
    std::puts("keydeck tests passed");
}
