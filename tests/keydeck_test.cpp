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
    std::puts("keydeck tests passed");
}
