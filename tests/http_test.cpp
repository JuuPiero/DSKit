// Host test of dsk::net::HttpRequest (bodies by Content-Length / chunked / close, headers, POST, redirects, 404, HEAD,
// refused https / connection), run against tests/http_server.mjs which starts this program with its port:
//   g++ -std=gnu++17 -O1 -Wall -Inative/include tests/http_test.cpp native/src/net.cpp native/src/platform.cpp -o <tmp>/http_test.exe -lws2_32
//   node tests/http_server.mjs <tmp>/http_test.exe
#include <dsk/net.h>
#include <cstdio>
#include <cstring>
#include <string>
#include <thread>
#include <chrono>

using namespace dsk::net;

static int fails = 0;
static void check(bool ok, const char* what) { std::printf("%s %s\n", ok ? "ok  " : "FAIL", what); if (!ok) fails++; }

static void run(HttpRequest& r) {
    for (int i = 0; i < 5000 && !r.finished(); i++) { r.update(); std::this_thread::sleep_for(std::chrono::milliseconds(1)); }
}
static std::string body(const HttpRequest& r) { return std::string(r.body().begin(), r.body().end()); }

int main(int argc, char** argv) {
    std::string base = std::string("http://127.0.0.1:") + argv[1];
    HttpRequest::HeaderList none;
    {
        HttpRequest r; r.start("GET", (base + "/len").c_str(), none, nullptr, 0); run(r);
        check(r.state() == HttpRequest::Done && r.status() == 200 && body(r) == "hello length", "content-length");
        check(r.header("x-test") == "a, b", "joined header");
        check(r.statusText() == "OK", "status text");
    }
    {
        HttpRequest r; r.start("GET", (base + "/chunked").c_str(), none, nullptr, 0); run(r);
        check(r.status() == 200 && body(r) == "part1-part2-part3", "chunked");
    }
    {
        HttpRequest r; r.start("GET", (base + "/close").c_str(), none, nullptr, 0); run(r);
        check(r.status() == 200 && body(r).size() == 200000, "until close (200000 bytes)");
    }
    {
        HttpRequest::HeaderList h{{"Content-Type", "application/json"}, {"X-Token", "abc"}};
        const char* js = "{\"a\":1}";
        HttpRequest r; r.start("POST", (base + "/echo").c_str(), h, (const uint8_t*)js, std::strlen(js)); run(r);
        check(r.status() == 201 && body(r) == "POST application/json abc {\"a\":1}", "post echo");
    }
    {
        HttpRequest r; r.start("GET", (base + "/redir").c_str(), none, nullptr, 0); run(r);
        check(r.status() == 200 && r.redirected() && body(r) == "hello length" && r.url() == base + "/len", "redirect");
    }
    {
        const char* b = "x";
        HttpRequest r; r.start("POST", (base + "/see-other").c_str(), none, (const uint8_t*)b, 1); run(r);
        check(r.status() == 200 && body(r) == "GET", "303 -> GET");
    }
    {
        HttpRequest r; r.start("GET", (base + "/missing").c_str(), none, nullptr, 0); run(r);
        check(r.state() == HttpRequest::Done && r.status() == 404 && r.statusText() == "Not Found", "404");
    }
    {
        HttpRequest r; r.start("HEAD", (base + "/len").c_str(), none, nullptr, 0); run(r);
        check(r.status() == 200 && r.body().empty(), "HEAD");
    }
    {
        HttpRequest r; r.start("GET", "https://example.com/", none, nullptr, 0); run(r);
        check(r.state() == HttpRequest::Failed, "https refused");
        std::printf("     error: %s\n", r.error().c_str());
    }
    {
        HttpRequest r; r.start("GET", "http://127.0.0.1:1/", none, nullptr, 0); run(r);
        check(r.state() == HttpRequest::Failed, "connection refused");
        std::printf("     error: %s\n", r.error().c_str());
    }
    std::printf(fails ? "%d FAILED\n" : "all passed\n", fails);
    return fails ? 1 : 0;
}
