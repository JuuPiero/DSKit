// DSKit - networking (dsk/net.h): sockets on soc:u (3DS) / Winsock (Windows host) / BSD sockets (other hosts),
// WebSocket client + server over them.
#include <dsk/net.h>
#include <dsk/platform.h>

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
typedef int socklen_t;
#define DSK_CLOSESOCK closesocket
static int sockErr() { return WSAGetLastError(); }
static bool wouldBlock(int e) { return e == WSAEWOULDBLOCK || e == WSAEINPROGRESS || e == WSAEALREADY; }
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#ifndef __3DS__
#include <netinet/tcp.h>
#endif
#define DSK_CLOSESOCK ::close
static int sockErr() { return errno; }
static bool wouldBlock(int e) { return e == EWOULDBLOCK || e == EAGAIN || e == EINPROGRESS || e == EALREADY; }
#endif

#ifdef __3DS__
#include <3ds.h>
#include <malloc.h>
#ifndef DSK_NET_SOC_BUFFER
#define DSK_NET_SOC_BUFFER 0x40000
#endif
#endif

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

namespace dsk {
namespace net {

static std::string g_error;
static void setError(const char* what, int code = 0) {
    char b[160];
    if (code) snprintf(b, sizeof b, "%s (error %d)", what, code);
    else snprintf(b, sizeof b, "%s", what);
    g_error = b;
}
const char* lastError() { return g_error.c_str(); }

// ---------------------------------------------------------------- service

#ifdef __3DS__
static void socShutdown() { socExit(); }
#endif

bool init() {
    static int state = 0;  // 0 = not tried, 1 = ok, -1 = failed
    if (state) return state > 0;
#if defined(_WIN32)
    WSADATA d;
    state = WSAStartup(MAKEWORD(2, 2), &d) == 0 ? 1 : -1;
    if (state < 0) setError("WSAStartup failed");
#elif defined(__3DS__)
    u32* buf = (u32*)memalign(0x1000, DSK_NET_SOC_BUFFER);
    if (!buf) {
        setError("no memory for the socket service buffer");
        state = -1;
        return false;
    }
    Result r = socInit(buf, DSK_NET_SOC_BUFFER);
    if (R_FAILED(r)) {
        free(buf);
        setError("socInit failed", (int)r);
        state = -1;
        return false;
    }
    atexit(socShutdown);
    state = 1;
#else
    state = 1;
#endif
    return state > 0;
}

bool resolve(const char* host, uint32_t& ip) {
    if (!init()) return false;
    if (!host || !*host || !strcmp(host, "0.0.0.0")) {
        ip = 0;
        return true;
    }
    if (!strcmp(host, "localhost")) {
        ip = 0x7f000001;
        return true;
    }
    in_addr a;
    if (inet_pton(AF_INET, host, &a) == 1) {
        ip = ntohl(a.s_addr);
        return true;
    }
    hostent* h = gethostbyname(host);
    if (!h || h->h_addrtype != AF_INET || !h->h_addr_list || !h->h_addr_list[0]) {
        setError("can't resolve the host name");
        return false;
    }
    uint32_t n;
    memcpy(&n, h->h_addr_list[0], 4);
    ip = ntohl(n);
    return true;
}

std::string ipString(uint32_t ip) {
    char b[24];
    snprintf(b, sizeof b, "%u.%u.%u.%u", (unsigned)((ip >> 24) & 255), (unsigned)((ip >> 16) & 255), (unsigned)((ip >> 8) & 255), (unsigned)(ip & 255));
    return b;
}

uint32_t localIp() {
    if (!init()) return 0;
#ifdef __3DS__
    return ntohl((uint32_t)gethostid());
#else
    // the address a UDP socket would use towards a public address (no packet is sent)
    int fd = (int)socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return 0;
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(53);
    a.sin_addr.s_addr = htonl(0x08080808);
    uint32_t ip = 0;
    if (::connect(fd, (sockaddr*)&a, sizeof a) == 0) {
        sockaddr_in me{};
        socklen_t len = sizeof me;
        if (getsockname(fd, (sockaddr*)&me, &len) == 0) ip = ntohl(me.sin_addr.s_addr);
    }
    DSK_CLOSESOCK(fd);
    return ip;
#endif
}

static bool setNonBlocking(int fd) {
#if defined(_WIN32)
    u_long on = 1;
    return ioctlsocket(fd, FIONBIO, &on) == 0;
#else
    int fl = fcntl(fd, F_GETFL, 0);
    return fl >= 0 && fcntl(fd, F_SETFL, fl | O_NONBLOCK) == 0;
#endif
}

static void setNoDelay(int fd) {
#if defined(TCP_NODELAY) && !defined(__3DS__)
    int on = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char*)&on, sizeof on);
#else
    (void)fd;
#endif
}

static sockaddr_in addrOf(uint32_t ip, uint16_t port) {
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_port = htons(port);
    a.sin_addr.s_addr = htonl(ip);
    return a;
}

static uint16_t portOf(int fd) {
    if (fd < 0) return 0;
    sockaddr_in a{};
    socklen_t len = sizeof a;
    if (getsockname(fd, (sockaddr*)&a, &len) != 0) return 0;
    return ntohs(a.sin_port);
}

// ---------------------------------------------------------------- TCP

TcpSocket& TcpSocket::operator=(TcpSocket&& o) noexcept {
    if (this != &o) {
        close();
        fd_ = o.fd_;
        connecting_ = o.connecting_;
        o.fd_ = -1;
        o.connecting_ = false;
    }
    return *this;
}

bool TcpSocket::connect(const char* host, uint16_t port) {
    close();
    uint32_t ip;
    if (!resolve(host, ip)) return false;
    int fd = (int)socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        setError("socket() failed", sockErr());
        return false;
    }
    if (!setNonBlocking(fd)) {
        DSK_CLOSESOCK(fd);
        setError("can't make the socket non-blocking", sockErr());
        return false;
    }
    setNoDelay(fd);
    sockaddr_in a = addrOf(ip, port);
    int r = ::connect(fd, (sockaddr*)&a, sizeof a);
    if (r != 0) {
        int e = sockErr();
        if (!wouldBlock(e)) {
            DSK_CLOSESOCK(fd);
            setError("connect() failed", e);
            return false;
        }
        connecting_ = true;
    } else connecting_ = false;
    fd_ = fd;
    return true;
}

int TcpSocket::pollConnect() {
    if (fd_ < 0) return -1;
    if (!connecting_) return 1;
#if defined(_WIN32)
    fd_set w, x;
    FD_ZERO(&w);
    FD_ZERO(&x);
    FD_SET((SOCKET)fd_, &w);
    FD_SET((SOCKET)fd_, &x);
    timeval tv{0, 0};
    int n = select(0, nullptr, &w, &x, &tv);
    if (n < 0) {
        setError("select() failed", sockErr());
        return -1;
    }
    if (FD_ISSET((SOCKET)fd_, &x)) {
        int err = 0;
        int len = sizeof err;
        getsockopt(fd_, SOL_SOCKET, SO_ERROR, (char*)&err, &len);
        setError("connection refused", err);
        return -1;
    }
    if (!FD_ISSET((SOCKET)fd_, &w)) return 0;
#else
    pollfd p{};
    p.fd = fd_;
    p.events = POLLOUT;
    int n = poll(&p, 1, 0);
    if (n < 0) {
        setError("poll() failed", sockErr());
        return -1;
    }
    if (n == 0) return 0;
    if (p.revents & (POLLERR | POLLHUP)) {
        int err = 0;
        socklen_t len = sizeof err;
        getsockopt(fd_, SOL_SOCKET, SO_ERROR, &err, &len);
        setError("connection refused", err);
        return -1;
    }
    if (!(p.revents & POLLOUT)) return 0;
#endif
    int err = 0;
    socklen_t len = sizeof err;
    if (getsockopt(fd_, SOL_SOCKET, SO_ERROR, (char*)&err, &len) == 0 && err != 0) {
        setError("connection failed", err);
        return -1;
    }
    connecting_ = false;
    return 1;
}

bool TcpSocket::listen(const char* addr, uint16_t port, int backlog) {
    close();
    uint32_t ip;
    if (!resolve(addr, ip)) return false;
    int fd = (int)socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        setError("socket() failed", sockErr());
        return false;
    }
#ifndef _WIN32
    int on = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, (const char*)&on, sizeof on);
#endif
    sockaddr_in a = addrOf(ip, port);
    if (::bind(fd, (sockaddr*)&a, sizeof a) != 0) {
        int e = sockErr();
        DSK_CLOSESOCK(fd);
        setError("bind() failed (port in use?)", e);
        return false;
    }
    if (::listen(fd, backlog) != 0 || !setNonBlocking(fd)) {
        int e = sockErr();
        DSK_CLOSESOCK(fd);
        setError("listen() failed", e);
        return false;
    }
    fd_ = fd;
    connecting_ = false;
    return true;
}

bool TcpSocket::accept(TcpSocket& out, uint32_t* fromIp) {
    if (fd_ < 0) return false;
    sockaddr_in a{};
    socklen_t len = sizeof a;
    int fd = (int)::accept(fd_, (sockaddr*)&a, &len);
    if (fd < 0) return false;
    if (!setNonBlocking(fd)) {
        DSK_CLOSESOCK(fd);
        return false;
    }
    setNoDelay(fd);
    out.close();
    out.fd_ = fd;
    out.connecting_ = false;
    if (fromIp) *fromIp = ntohl(a.sin_addr.s_addr);
    return true;
}

int TcpSocket::send(const uint8_t* p, int n) {
    if (fd_ < 0) return -1;
    if (n <= 0) return 0;
    int r = (int)::send(fd_, (const char*)p, n, MSG_NOSIGNAL);
    if (r >= 0) return r;
    int e = sockErr();
    if (wouldBlock(e)) return 0;
    setError("send() failed", e);
    return -1;
}

int TcpSocket::recv(uint8_t* p, int n) {
    if (fd_ < 0) return -1;
    int r = (int)::recv(fd_, (char*)p, n, 0);
    if (r > 0) return r;
    if (r == 0) {
        setError("connection closed by the peer");
        return -1;
    }
    int e = sockErr();
    if (wouldBlock(e)) return 0;
    setError("recv() failed", e);
    return -1;
}

void TcpSocket::close() {
    if (fd_ >= 0) DSK_CLOSESOCK(fd_);
    fd_ = -1;
    connecting_ = false;
}

uint16_t TcpSocket::localPort() const { return portOf(fd_); }

// ---------------------------------------------------------------- UDP

bool UdpSocket::bind(const char* addr, uint16_t port) {
    close();
    uint32_t ip;
    if (!resolve(addr, ip)) return false;
    int fd = (int)socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) {
        setError("socket() failed", sockErr());
        return false;
    }
    sockaddr_in a = addrOf(ip, port);
    if (::bind(fd, (sockaddr*)&a, sizeof a) != 0 || !setNonBlocking(fd)) {
        int e = sockErr();
        DSK_CLOSESOCK(fd);
        setError("bind() failed (port in use?)", e);
        return false;
    }
    fd_ = fd;
    return true;
}

bool UdpSocket::sendTo(uint32_t ip, uint16_t port, const uint8_t* p, int n) {
    if (fd_ < 0) return false;
    sockaddr_in a = addrOf(ip, port);
    int r = (int)::sendto(fd_, (const char*)p, n, MSG_NOSIGNAL, (sockaddr*)&a, sizeof a);
    if (r == n) return true;
    if (r < 0 && !wouldBlock(sockErr())) setError("sendto() failed", sockErr());
    return false;
}

int UdpSocket::recvFrom(uint8_t* p, int n, uint32_t& ip, uint16_t& port) {
    if (fd_ < 0) return -1;
    sockaddr_in a{};
    socklen_t len = sizeof a;
    int r = (int)::recvfrom(fd_, (char*)p, n, 0, (sockaddr*)&a, &len);
    if (r >= 0) {
        ip = ntohl(a.sin_addr.s_addr);
        port = ntohs(a.sin_port);
        return r;
    }
    int e = sockErr();
#if defined(_WIN32)
    // an ICMP "port unreachable" of an earlier datagram: not an error of this socket
    if (e == WSAECONNRESET || e == WSAEMSGSIZE) return 0;
#endif
    if (wouldBlock(e)) return 0;
    setError("recvfrom() failed", e);
    return -1;
}

void UdpSocket::close() {
    if (fd_ >= 0) DSK_CLOSESOCK(fd_);
    fd_ = -1;
}

uint16_t UdpSocket::localPort() const { return portOf(fd_); }

// ---------------------------------------------------------------- SHA-1 / base64 (WebSocket handshake)

void sha1(const uint8_t* data, size_t n, uint8_t out[20]) {
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    uint64_t bits = (uint64_t)n * 8;
    size_t total = ((n + 8) / 64 + 1) * 64;
    std::vector<uint8_t> m(total, 0);
    if (n) memcpy(m.data(), data, n);
    m[n] = 0x80;
    for (int i = 0; i < 8; i++) m[total - 1 - i] = (uint8_t)(bits >> (8 * i));
    auto rol = [](uint32_t x, int c) { return (x << c) | (x >> (32 - c)); };
    for (size_t off = 0; off < total; off += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++) w[i] = (uint32_t)m[off + i * 4] << 24 | (uint32_t)m[off + i * 4 + 1] << 16 | (uint32_t)m[off + i * 4 + 2] << 8 | m[off + i * 4 + 3];
        for (int i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; i++) {
            uint32_t f, k;
            if (i < 20) f = (b & c) | (~b & d), k = 0x5A827999;
            else if (i < 40) f = b ^ c ^ d, k = 0x6ED9EBA1;
            else if (i < 60) f = (b & c) | (b & d) | (c & d), k = 0x8F1BBCDC;
            else f = b ^ c ^ d, k = 0xCA62C1D6;
            uint32_t t = rol(a, 5) + f + e + k + w[i];
            e = d;
            d = c;
            c = rol(b, 30);
            b = a;
            a = t;
        }
        h[0] += a, h[1] += b, h[2] += c, h[3] += d, h[4] += e;
    }
    for (int i = 0; i < 5; i++) out[i * 4] = (uint8_t)(h[i] >> 24), out[i * 4 + 1] = (uint8_t)(h[i] >> 16), out[i * 4 + 2] = (uint8_t)(h[i] >> 8), out[i * 4 + 3] = (uint8_t)h[i];
}

std::string base64(const uint8_t* d, size_t n) {
    static const char* A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string s;
    for (size_t i = 0; i < n; i += 3) {
        uint32_t v = (uint32_t)d[i] << 16 | (i + 1 < n ? (uint32_t)d[i + 1] << 8 : 0) | (i + 2 < n ? d[i + 2] : 0);
        s += A[(v >> 18) & 63];
        s += A[(v >> 12) & 63];
        s += i + 1 < n ? A[(v >> 6) & 63] : '=';
        s += i + 2 < n ? A[v & 63] : '=';
    }
    return s;
}

static std::string acceptKey(const std::string& key) {
    std::string s = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    uint8_t h[20];
    sha1((const uint8_t*)s.data(), s.size(), h);
    return base64(h, 20);
}

// ---------------------------------------------------------------- WebSocket

static const size_t MAX_MESSAGE = 16u << 20;  // 16 MB
static const size_t MAX_HEADER = 16384;

static uint32_t rng() {
    static uint32_t s = 0;
    if (!s) s = (uint32_t)(platform::nowMs() * 1000.0) ^ 0x9E3779B9u ^ (uint32_t)(uintptr_t)&s;
    s ^= s << 13;
    s ^= s >> 17;
    s ^= s << 5;
    return s;
}

void WebSocket::fail(const char* why) {
    if (error_.empty()) error_ = why;
    sock_.close();
    state_ = Closed;
}

bool WebSocket::connect(const char* url) {
    abort();
    error_.clear();
    closeCode_ = 0;
    closeReason_.clear();
    server_ = false;
    std::string u = url ? url : "";
    if (u.compare(0, 6, "wss://") == 0) {
        error_ = "wss:// (TLS) is not supported: connect with ws://";
        return false;
    }
    if (u.compare(0, 5, "ws://") != 0) {
        error_ = "the URL must start with ws://";
        return false;
    }
    std::string rest = u.substr(5);
    size_t slash = rest.find('/');
    std::string hostPort = slash == std::string::npos ? rest : rest.substr(0, slash);
    path_ = slash == std::string::npos ? "/" : rest.substr(slash);
    size_t colon = hostPort.rfind(':');
    host_ = colon == std::string::npos ? hostPort : hostPort.substr(0, colon);
    port_ = colon == std::string::npos ? 80 : (uint16_t)atoi(hostPort.c_str() + colon + 1);
    if (host_.empty()) {
        error_ = "no host in the URL";
        return false;
    }
    if (!sock_.connect(host_.c_str(), port_)) {
        error_ = lastError();
        return false;
    }
    uint8_t k[16];
    for (int i = 0; i < 16; i++) k[i] = (uint8_t)rng();
    key_ = base64(k, 16);
    state_ = Connecting;
    return true;
}

void WebSocket::acceptSocket(TcpSocket&& s, uint32_t ip, const std::string& expectPath) {
    abort();
    error_.clear();
    closeCode_ = 0;
    closeReason_.clear();
    server_ = true;
    sock_ = std::move(s);
    peerIp_ = ip;
    expectPath_ = expectPath;
    state_ = Handshake;
}

void WebSocket::flushOut() {
    while (outAt_ < out_.size()) {
        int n = sock_.send(out_.data() + outAt_, (int)std::min<size_t>(out_.size() - outAt_, 65536));
        if (n < 0) {
            fail(lastError());
            return;
        }
        if (n == 0) break;
        outAt_ += (size_t)n;
    }
    if (outAt_ == out_.size()) {
        out_.clear();
        outAt_ = 0;
    } else if (outAt_ > 65536) {
        out_.erase(out_.begin(), out_.begin() + (long)outAt_);
        outAt_ = 0;
    }
}

void WebSocket::readIn() {
    uint8_t buf[8192];
    for (int guard = 0; guard < 256; guard++) {
        int n = sock_.recv(buf, sizeof buf);
        if (n < 0) {
            // frames that arrived with the end of the stream are still read (a close frame + FIN in one burst)
            if (state_ == Open || state_ == Closing) parseFrames();
            if (state_ == Closed) return;
            if (state_ == Closing) {
                sock_.close();
                state_ = Closed;
            } else fail(lastError());
            return;
        }
        if (n == 0) return;
        in_.insert(in_.end(), buf, buf + n);
        if (in_.size() > MAX_MESSAGE + MAX_HEADER) {
            fail("message too large");
            return;
        }
    }
}

static std::string lower(std::string s) {
    for (char& c : s) c = (char)tolower((unsigned char)c);
    return s;
}
// header value of `name` (lower case) in an HTTP head, "" when absent
static std::string headerOf(const std::string& head, const char* name) {
    size_t at = 0;
    while ((at = head.find("\r\n", at)) != std::string::npos) {
        at += 2;
        size_t end = head.find("\r\n", at);
        if (end == std::string::npos) end = head.size();
        std::string line = head.substr(at, end - at);
        size_t colon = line.find(':');
        if (colon != std::string::npos && lower(line.substr(0, colon)) == name) {
            size_t v = colon + 1;
            while (v < line.size() && (line[v] == ' ' || line[v] == '\t')) v++;
            size_t e = line.size();
            while (e > v && (line[e - 1] == ' ' || line[e - 1] == '\t')) e--;
            return line.substr(v, e - v);
        }
    }
    return "";
}

bool WebSocket::clientHandshake() {
    auto it = std::search(in_.begin(), in_.end(), "\r\n\r\n", "\r\n\r\n" + 4);
    if (it == in_.end()) {
        if (in_.size() > MAX_HEADER) fail("bad handshake response");
        return false;
    }
    size_t headLen = (size_t)(it - in_.begin()) + 4;
    std::string head(in_.begin(), in_.begin() + (long)headLen);
    in_.erase(in_.begin(), in_.begin() + (long)headLen);
    if (head.compare(0, 12, "HTTP/1.1 101") != 0 && head.compare(0, 12, "HTTP/1.0 101") != 0) {
        size_t eol = head.find("\r\n");
        fail(("the server refused the WebSocket: " + head.substr(0, eol)).c_str());
        return false;
    }
    if (headerOf(head, "sec-websocket-accept") != acceptKey(key_)) {
        fail("bad Sec-WebSocket-Accept from the server");
        return false;
    }
    state_ = Open;
    return true;
}

bool WebSocket::serverHandshake() {
    auto it = std::search(in_.begin(), in_.end(), "\r\n\r\n", "\r\n\r\n" + 4);
    if (it == in_.end()) {
        if (in_.size() > MAX_HEADER) fail("request too large");
        return false;
    }
    size_t headLen = (size_t)(it - in_.begin()) + 4;
    std::string head(in_.begin(), in_.begin() + (long)headLen);
    in_.erase(in_.begin(), in_.begin() + (long)headLen);
    // GET /path HTTP/1.1
    size_t sp1 = head.find(' '), sp2 = sp1 == std::string::npos ? sp1 : head.find(' ', sp1 + 1);
    std::string method = sp1 == std::string::npos ? "" : head.substr(0, sp1);
    path_ = sp2 == std::string::npos ? "/" : head.substr(sp1 + 1, sp2 - sp1 - 1);
    std::string pathOnly = path_.substr(0, path_.find('?'));
    std::string key = headerOf(head, "sec-websocket-key");
    auto refuse = [&](const char* status, const char* why) {
        std::string r = std::string("HTTP/1.1 ") + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        out_.insert(out_.end(), r.begin(), r.end());
        flushOut();
        fail(why);
    };
    if (method != "GET" || key.empty() || lower(headerOf(head, "upgrade")) != "websocket") {
        refuse("400 Bad Request", "not a WebSocket request");
        return false;
    }
    if (!expectPath_.empty() && expectPath_ != "/" && pathOnly != expectPath_) {
        refuse("400 Bad Request", "wrong path");
        return false;
    }
    std::string r = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acceptKey(key) + "\r\n\r\n";
    out_.insert(out_.end(), r.begin(), r.end());
    state_ = Open;
    return true;
}

void WebSocket::queueFrame(uint8_t opcode, const uint8_t* data, size_t n) {
    uint8_t h[14];
    size_t hl = 2;
    h[0] = (uint8_t)(0x80 | opcode);
    uint8_t mask = server_ ? 0 : 0x80;
    if (n < 126) h[1] = (uint8_t)(mask | n);
    else if (n < 65536) {
        h[1] = (uint8_t)(mask | 126);
        h[2] = (uint8_t)(n >> 8);
        h[3] = (uint8_t)n;
        hl = 4;
    } else {
        h[1] = (uint8_t)(mask | 127);
        for (int i = 0; i < 8; i++) h[2 + i] = (uint8_t)((uint64_t)n >> (56 - 8 * i));
        hl = 10;
    }
    uint8_t key[4] = {0, 0, 0, 0};
    if (!server_) {
        uint32_t k = rng();
        for (int i = 0; i < 4; i++) key[i] = h[hl++] = (uint8_t)(k >> (8 * i));
    }
    out_.insert(out_.end(), h, h + hl);
    size_t at = out_.size();
    out_.insert(out_.end(), data, data + n);
    if (!server_)
        for (size_t i = 0; i < n; i++) out_[at + i] ^= key[i & 3];
}

bool WebSocket::parseFrames() {
    size_t at = 0;
    bool any = false;
    while (state_ == Open || state_ == Closing) {
        if (in_.size() - at < 2) break;
        const uint8_t* p = in_.data() + at;
        bool fin = (p[0] & 0x80) != 0;
        uint8_t op = p[0] & 0x0f;
        bool masked = (p[1] & 0x80) != 0;
        uint64_t len = p[1] & 0x7f;
        size_t hl = 2;
        if (len == 126) {
            if (in_.size() - at < 4) break;
            len = (uint64_t)p[2] << 8 | p[3];
            hl = 4;
        } else if (len == 127) {
            if (in_.size() - at < 10) break;
            len = 0;
            for (int i = 0; i < 8; i++) len = len << 8 | p[2 + i];
            hl = 10;
        }
        if (len > MAX_MESSAGE) {
            fail("message too large");
            return any;
        }
        if (masked) hl += 4;
        if (in_.size() - at < hl + len) break;
        uint8_t* payload = in_.data() + at + hl;
        if (masked) {
            const uint8_t* key = payload - 4;
            for (uint64_t i = 0; i < len; i++) payload[i] ^= key[i & 3];
        }
        at += hl + (size_t)len;
        switch (op) {
            case 0x0:  // continuation
                frag_.insert(frag_.end(), payload, payload + len);
                if (frag_.size() > MAX_MESSAGE) {
                    fail("message too large");
                    return any;
                }
                if (fin) {
                    msgs_.push_back(std::move(frag_));
                    msgBinary_.push_back(fragOp_ == 0x2);
                    frag_.clear();
                    any = true;
                }
                break;
            case 0x1:
            case 0x2:
                if (fin) {
                    msgs_.emplace_back(payload, payload + len);
                    msgBinary_.push_back(op == 0x2);
                    any = true;
                } else {
                    frag_.assign(payload, payload + len);
                    fragOp_ = op;
                }
                break;
            case 0x8: {  // close: answer it, then the socket closes
                closeCode_ = len >= 2 ? (uint16_t)(payload[0] << 8 | payload[1]) : 1005;
                closeReason_.assign((const char*)payload + (len > 2 ? 2 : len), (const char*)payload + len);
                if (state_ == Open) {
                    uint8_t c[2] = {(uint8_t)(closeCode_ >> 8), (uint8_t)closeCode_};
                    queueFrame(0x8, c, len >= 2 ? 2 : 0);
                    flushOut();
                }
                if (error_.empty()) error_ = "closed by the peer";
                sock_.close();
                state_ = Closed;
                break;
            }
            case 0x9:  // ping → pong
                queueFrame(0xA, payload, (size_t)len);
                break;
            case 0xA:
                break;
            default:
                fail("bad WebSocket frame");
                return any;
        }
    }
    if (at) in_.erase(in_.begin(), in_.begin() + (long)at);
    return any;
}

void WebSocket::update() {
    if (state_ == Closed) return;
    if (state_ == Connecting) {
        int c = sock_.pollConnect();
        if (c < 0) {
            fail(lastError());
            return;
        }
        if (c == 0) return;
        std::string req = "GET " + path_ + " HTTP/1.1\r\nHost: " + host_ + ":" + std::to_string(port_) +
                          "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key_ + "\r\nSec-WebSocket-Version: 13\r\n\r\n";
        out_.insert(out_.end(), req.begin(), req.end());
        state_ = Handshake;
    }
    flushOut();
    if (state_ == Closed) return;
    readIn();
    if (state_ == Handshake) {
        if (server_ ? !serverHandshake() : !clientHandshake()) {
            flushOut();
            return;
        }
    }
    if (state_ == Open || state_ == Closing) parseFrames();
    if (state_ != Closed) flushOut();
    if (state_ == Closing && platform::nowMs() - closingSince_ > 1000) {
        sock_.close();
        state_ = Closed;
    }
}

bool WebSocket::send(const uint8_t* data, size_t n, bool binary) {
    if (state_ != Open) return false;
    queueFrame(binary ? 0x2 : 0x1, data, n);
    // small messages leave at once (latency); the rest at update()
    flushOut();
    return state_ == Open;
}

bool WebSocket::receive(std::vector<uint8_t>& out, bool* binary) {
    if (msgHead_ >= msgs_.size()) {
        msgs_.clear();
        msgBinary_.clear();
        msgHead_ = 0;
        return false;
    }
    out.swap(msgs_[msgHead_]);
    if (binary) *binary = msgBinary_[msgHead_];
    msgHead_++;
    return true;
}

void WebSocket::close(uint16_t code, const char* reason) {
    if (state_ == Open) {
        std::vector<uint8_t> p{(uint8_t)(code >> 8), (uint8_t)code};
        if (reason) p.insert(p.end(), reason, reason + strnlen(reason, 120));
        queueFrame(0x8, p.data(), p.size());
        flushOut();
        state_ = Closing;
        closingSince_ = platform::nowMs();
    } else if (state_ != Closing) abort();
}

void WebSocket::abort() {
    sock_.close();
    state_ = Closed;
    out_.clear();
    in_.clear();
    outAt_ = 0;
    frag_.clear();
}

// ---------------------------------------------------------------- WebSocketServer

bool WebSocketServer::listen(const char* addr, uint16_t port, const char* path) {
    close();
    path_ = path && *path ? path : "/";
    return sock_.listen(addr, port);
}

void WebSocketServer::update() {
    TcpSocket s;
    uint32_t ip = 0;
    for (int guard = 0; guard < 16 && sock_.accept(s, &ip); guard++) {
        WebSocket* ws = new WebSocket();
        ws->acceptSocket(std::move(s), ip, path_);
        pending_.push_back(ws);
    }
    for (WebSocket* ws : pending_) ws->update();
}

WebSocket* WebSocketServer::accept() {
    for (size_t i = 0; i < pending_.size(); i++) {
        WebSocket* ws = pending_[i];
        if (ws->state() == WebSocket::Handshake) continue;
        pending_.erase(pending_.begin() + (long)i);
        if (ws->isOpen()) return ws;
        delete ws;  // refused / failed handshake
        i--;
    }
    return nullptr;
}

void WebSocketServer::close() {
    for (WebSocket* ws : pending_) delete ws;
    pending_.clear();
    sock_.close();
}

// ---------------------------------------------------------------- HTTP client

static const size_t MAX_HTTP_BODY = 64u << 20;  // 64 MB

void HttpRequest::abort() {
    sock_.close();
    if (!finished()) state_ = Idle;
}

void HttpRequest::fail(const char* why) {
    if (error_.empty()) error_ = why && *why ? why : "network error";
    sock_.close();
    state_ = Failed;
}

std::string HttpRequest::header(const char* name) const {
    std::string n = lower(name ? name : ""), out;
    for (auto& h : respHeaders_)
        if (h.first == n) out += (out.empty() ? "" : ", ") + h.second;
    return out;
}

// connects to `url` and queues the request (method_ / reqHeaders_ / reqBody_)
bool HttpRequest::open(const std::string& u) {
    sock_.close();
    if (u.compare(0, 8, "https://") == 0) {
        fail("https:// (TLS) is not supported: use http://");
        return false;
    }
    if (u.compare(0, 7, "http://") != 0) {
        fail("the URL must start with http://");
        return false;
    }
    std::string rest = u.substr(7);
    size_t slash = rest.find_first_of("/?#");
    std::string hostPort = slash == std::string::npos ? rest : rest.substr(0, slash);
    path_ = slash == std::string::npos ? "/" : rest.substr(slash);
    size_t hash = path_.find('#');
    if (hash != std::string::npos) path_.resize(hash);
    if (path_.empty() || path_[0] != '/') path_ = "/" + path_;
    size_t at = hostPort.rfind('@');  // user:pass@ is not sent
    if (at != std::string::npos) hostPort = hostPort.substr(at + 1);
    size_t colon = hostPort.rfind(':');
    host_ = colon == std::string::npos ? hostPort : hostPort.substr(0, colon);
    port_ = colon == std::string::npos ? 80 : (uint16_t)atoi(hostPort.c_str() + colon + 1);
    if (host_.empty()) {
        fail("no host in the URL");
        return false;
    }
    url_ = u;
    if (!init()) {
        fail(lastError());
        return false;
    }
    if (!sock_.connect(host_.c_str(), port_)) {
        fail(lastError());
        return false;
    }
    std::string head = method_ + " " + path_ + " HTTP/1.1\r\nHost: " + host_;
    if (port_ != 80) head += ":" + std::to_string(port_);
    head += "\r\nConnection: close\r\n";
    bool hasAccept = false;
    for (auto& h : reqHeaders_) {
        std::string n = lower(h.first);
        if (n == "host" || n == "connection" || n == "content-length" || n == "transfer-encoding") continue;
        if (n == "accept") hasAccept = true;
        head += h.first + ": " + h.second + "\r\n";
    }
    if (!hasAccept) head += "Accept: */*\r\n";
    bool bodyMethod = method_ != "GET" && method_ != "HEAD";
    if (!reqBody_.empty() || bodyMethod) head += "Content-Length: " + std::to_string(reqBody_.size()) + "\r\n";
    head += "\r\n";
    out_.assign(head.begin(), head.end());
    if (bodyMethod) out_.insert(out_.end(), reqBody_.begin(), reqBody_.end());
    outAt_ = 0;
    in_.clear();
    body_.clear();
    respHeaders_.clear();
    headDone_ = chunked_ = noBody_ = false;
    contentLength_ = -1;
    status_ = 0;
    statusText_.clear();
    state_ = Connecting;
    return true;
}

bool HttpRequest::start(const char* method, const char* url, const HeaderList& headers, const uint8_t* body, size_t n) {
    abort();
    error_.clear();
    redirects_ = 0;
    method_ = method && *method ? method : "GET";
    for (char& c : method_) c = (char)toupper((unsigned char)c);
    reqHeaders_ = headers;
    reqBody_.assign(body, body + (body ? n : 0));
    return open(url ? url : "");
}

bool HttpRequest::parseHead() {
    auto it = std::search(in_.begin(), in_.end(), "\r\n\r\n", "\r\n\r\n" + 4);
    if (it == in_.end()) {
        if (in_.size() > MAX_HEADER) fail("bad HTTP response");
        return false;
    }
    size_t headLen = (size_t)(it - in_.begin()) + 4;
    std::string head(in_.begin(), in_.begin() + (long)headLen);
    in_.erase(in_.begin(), in_.begin() + (long)headLen);
    // status line: HTTP/1.1 200 OK
    size_t eol = head.find("\r\n");
    std::string line = head.substr(0, eol);
    size_t sp = line.find(' ');
    if (line.compare(0, 5, "HTTP/") != 0 || sp == std::string::npos) {
        fail("bad HTTP response");
        return false;
    }
    status_ = atoi(line.c_str() + sp + 1);
    size_t sp2 = line.find(' ', sp + 1);
    statusText_ = sp2 == std::string::npos ? "" : line.substr(sp2 + 1);
    // 1xx (100 Continue...): skip, the real head follows
    if (status_ >= 100 && status_ < 200) return parseHead();
    size_t at = eol + 2;
    while (at < head.size()) {
        size_t end = head.find("\r\n", at);
        if (end == std::string::npos || end == at) break;
        std::string l = head.substr(at, end - at);
        at = end + 2;
        size_t colon = l.find(':');
        if (colon == std::string::npos) continue;
        size_t v = colon + 1, e = l.size();
        while (v < e && (l[v] == ' ' || l[v] == '\t')) v++;
        while (e > v && (l[e - 1] == ' ' || l[e - 1] == '\t')) e--;
        respHeaders_.emplace_back(lower(l.substr(0, colon)), l.substr(v, e - v));
    }
    chunked_ = lower(header("transfer-encoding")).find("chunked") != std::string::npos;
    std::string cl = header("content-length");
    contentLength_ = !chunked_ && !cl.empty() ? strtoll(cl.c_str(), nullptr, 10) : -1;
    noBody_ = method_ == "HEAD" || status_ == 204 || status_ == 304;
    headDone_ = true;
    return true;
}

// moves received bytes into body_; true once the body is complete
bool HttpRequest::parseBody(bool closed) {
    if (noBody_) return true;
    if (!chunked_) {
        body_.insert(body_.end(), in_.begin(), in_.end());
        in_.clear();
        if (contentLength_ >= 0 && (int64_t)body_.size() >= contentLength_) {
            body_.resize((size_t)contentLength_);
            return true;
        }
        return closed;
    }
    // chunked: <hex size>[;ext]\r\n<data>\r\n ... 0\r\n[trailers]\r\n
    for (;;) {
        auto it = std::search(in_.begin(), in_.end(), "\r\n", "\r\n" + 2);
        if (it == in_.end()) return false;
        std::string sizeLine(in_.begin(), it);
        size_t n = (size_t)strtoul(sizeLine.c_str(), nullptr, 16);
        size_t lineLen = (size_t)(it - in_.begin()) + 2;
        if (n == 0) return true;  // trailers ignored
        if (in_.size() < lineLen + n + 2) return false;
        body_.insert(body_.end(), in_.begin() + (long)lineLen, in_.begin() + (long)(lineLen + n));
        in_.erase(in_.begin(), in_.begin() + (long)(lineLen + n + 2));
    }
}

void HttpRequest::finish() {
    sock_.close();
    // redirects
    std::string loc = header("location");
    if ((status_ == 301 || status_ == 302 || status_ == 303 || status_ == 307 || status_ == 308) && !loc.empty()) {
        if (++redirects_ > 10) {
            fail("too many redirects");
            return;
        }
        std::string next = loc;
        if (loc.compare(0, 7, "http://") != 0 && loc.compare(0, 8, "https://") != 0) {
            std::string origin = "http://" + host_ + (port_ != 80 ? ":" + std::to_string(port_) : "");
            if (loc[0] == '/') next = origin + loc;
            else {
                std::string dir = path_.substr(0, path_.find('?'));
                dir = dir.substr(0, dir.rfind('/') + 1);
                next = origin + dir + loc;
            }
        }
        if (status_ == 303 || ((status_ == 301 || status_ == 302) && method_ == "POST")) {
            method_ = "GET";
            reqBody_.clear();
        }
        open(next);
        return;
    }
    state_ = Done;
}

void HttpRequest::update() {
    for (int guard = 0; guard < 4 && !finished() && state_ != Idle; guard++) {
        if (state_ == Connecting) {
            int r = sock_.pollConnect();
            if (r < 0) return fail(lastError());
            if (r == 0) return;
            state_ = Sending;
        }
        if (state_ == Sending) {
            while (outAt_ < out_.size()) {
                int n = sock_.send(out_.data() + outAt_, (int)std::min<size_t>(out_.size() - outAt_, 65536));
                if (n < 0) return fail(lastError());
                if (n == 0) return;
                outAt_ += (size_t)n;
            }
            out_.clear();
            outAt_ = 0;
            state_ = Receiving;
        }
        if (state_ == Receiving) {
            uint8_t buf[8192];
            bool closed = false;
            for (int g = 0; g < 256; g++) {
                int n = sock_.recv(buf, sizeof buf);
                if (n < 0) {
                    closed = true;
                    break;
                }
                if (n == 0) break;
                in_.insert(in_.end(), buf, buf + n);
                if (in_.size() + body_.size() > MAX_HTTP_BODY) return fail("response too large");
            }
            if (!headDone_ && !parseHead()) {
                if (closed && state_ != Failed) fail(in_.empty() ? "the server closed the connection" : "bad HTTP response");
                return;
            }
            if (state_ == Failed) return;
            if (parseBody(closed)) {
                finish();
                continue;  // a redirect connects again
            }
            if (closed) return fail("the connection closed before the end of the response");
            return;
        }
    }
}

}  // namespace net
}  // namespace dsk
