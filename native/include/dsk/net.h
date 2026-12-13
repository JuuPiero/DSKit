// DSKit - networking: non-blocking TCP / UDP sockets (3DS soc:u, host BSD sockets / Winsock) and WebSocket
// connections (RFC 6455: client + server, binary / text messages, ping / close; no TLS, no extensions), HTTP/1.1
// requests (client, http:// only).
//
// Everything is polled from the game loop: nothing blocks, nothing runs on another thread. Call `update()`
// of a WebSocket / WebSocketServer once per frame (it moves the queued bytes both ways), then read the
// messages that arrived.
//
// 3DS: soc:u needs a page-aligned buffer handed to the service for its whole life (`init`, at most once:
// DSK_NET_SOC_BUFFER bytes, default 256 KB); Citra maps it onto the PC's sockets. Only IPv4.
#pragma once
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace dsk {
namespace net {

// Starts the socket service once (later calls return the first result). False = no network.
bool init();
// Last error of this module (a short English message).
const char* lastError();
// IPv4 of "1.2.3.4" or a host name (DNS), in host byte order. False when it can't be resolved.
bool resolve(const char* host, uint32_t& ip);
std::string ipString(uint32_t ip);
// This device's IPv4 on the local network (0 = unknown).
uint32_t localIp();

class TcpSocket {
public:
    TcpSocket() = default;
    ~TcpSocket() { close(); }
    TcpSocket(const TcpSocket&) = delete;
    TcpSocket& operator=(const TcpSocket&) = delete;
    TcpSocket(TcpSocket&& o) noexcept : fd_(o.fd_), connecting_(o.connecting_) { o.fd_ = -1; o.connecting_ = false; }
    TcpSocket& operator=(TcpSocket&& o) noexcept;

    // Starts a non-blocking connection (pollConnect tells when it is done).
    bool connect(const char* host, uint16_t port);
    // 1 = connected, 0 = still connecting, -1 = failed (lastError).
    int pollConnect();
    // Listens on addr ("0.0.0.0" / "" = every interface).
    bool listen(const char* addr, uint16_t port, int backlog = 8);
    // A pending connection (false = none now). `fromIp` = the peer's address.
    bool accept(TcpSocket& out, uint32_t* fromIp = nullptr);
    // Bytes sent (0 = would block), -1 = error / closed.
    int send(const uint8_t* p, int n);
    // Bytes received, 0 = nothing now, -1 = closed by the peer / error.
    int recv(uint8_t* p, int n);
    void close();
    bool isOpen() const { return fd_ >= 0; }
    // The port a listening socket got (listen(.., 0) picks a free one).
    uint16_t localPort() const;

private:
    int fd_ = -1;
    bool connecting_ = false;
};

class UdpSocket {
public:
    UdpSocket() = default;
    ~UdpSocket() { close(); }
    UdpSocket(const UdpSocket&) = delete;
    UdpSocket& operator=(const UdpSocket&) = delete;
    // Binds a non-blocking socket (port 0 = any free port).
    bool bind(const char* addr, uint16_t port);
    // false when the datagram can't be sent now.
    bool sendTo(uint32_t ip, uint16_t port, const uint8_t* p, int n);
    // Bytes of the next datagram (0 = none), -1 = error.
    int recvFrom(uint8_t* p, int n, uint32_t& ip, uint16_t& port);
    void close();
    bool isOpen() const { return fd_ >= 0; }
    uint16_t localPort() const;

private:
    int fd_ = -1;
};

// One WebSocket connection: a client (`connect`) or the server side of an accepted socket (WebSocketServer).
class WebSocket {
public:
    enum State : uint8_t { Closed, Connecting, Handshake, Open, Closing };

    WebSocket() = default;
    ~WebSocket() { abort(); }
    WebSocket(const WebSocket&) = delete;
    WebSocket& operator=(const WebSocket&) = delete;

    // Client: "ws://host[:port][/path]" (wss:// needs TLS: refused). The Open state follows once the server accepted.
    bool connect(const char* url);
    // Moves queued bytes both ways, runs the handshake, answers pings. Call once per frame.
    void update();
    State state() const { return state_; }
    bool isOpen() const { return state_ == Open; }
    // Queues one message (false when not open). The bytes are copied.
    bool send(const uint8_t* data, size_t n, bool binary = true);
    // The next complete message: true and `out` filled (binary / text in `binary`).
    bool receive(std::vector<uint8_t>& out, bool* binary = nullptr);
    // Starts the closing handshake (the socket closes once the peer answers or after a second).
    void close(uint16_t code = 1000, const char* reason = "");
    // Closes the socket at once.
    void abort();
    // Why the connection failed / closed (empty while fine).
    const std::string& error() const { return error_; }
    // Close code the peer sent (0 = none).
    uint16_t closeCode() const { return closeCode_; }
    // Reason text of the peer's close frame (UTF-8, empty = none).
    const std::string& closeReason() const { return closeReason_; }
    // Server side: the request path ("/game").
    const std::string& path() const { return path_; }
    uint32_t peerIp() const { return peerIp_; }
    // Bytes waiting to be sent.
    size_t pendingBytes() const { return out_.size() - outAt_; }

    // @internal WebSocketServer: an accepted socket whose handshake update() runs; `expectPath` empty = any path
    void acceptSocket(TcpSocket&& s, uint32_t ip, const std::string& expectPath);

private:
    void fail(const char* why);
    void flushOut();
    void readIn();
    bool clientHandshake();
    bool serverHandshake();
    bool parseFrames();
    void queueFrame(uint8_t opcode, const uint8_t* data, size_t n);

    TcpSocket sock_;
    State state_ = Closed;
    bool server_ = false;
    std::string host_, path_, key_, expectPath_, error_, closeReason_;
    uint16_t port_ = 0, closeCode_ = 0;
    uint32_t peerIp_ = 0;
    double closingSince_ = 0;
    std::vector<uint8_t> out_, in_;
    size_t outAt_ = 0;
    // complete messages, oldest first ([0, msgHead_) taken)
    std::vector<std::vector<uint8_t>> msgs_;
    std::vector<bool> msgBinary_;
    size_t msgHead_ = 0;
    // fragmented message being assembled
    std::vector<uint8_t> frag_;
    uint8_t fragOp_ = 0;
};

// A WebSocket listener: accepts connections and runs their handshakes; `accept` hands out the open ones.
class WebSocketServer {
public:
    ~WebSocketServer() { close(); }
    // path = the endpoint ("/" = any path is accepted, like a server without a path).
    bool listen(const char* addr, uint16_t port, const char* path = "/");
    void update();
    // The next connection whose handshake completed (owned by the caller), or nullptr.
    WebSocket* accept();
    void close();
    bool isListening() const { return sock_.isOpen(); }
    uint16_t port() const { return sock_.localPort(); }

private:
    TcpSocket sock_;
    std::string path_;
    std::vector<WebSocket*> pending_;
};

// One HTTP/1.1 request (client), non-blocking: `start`, then `update()` once per frame until `finished()`.
// http:// only (no TLS); `Connection: close` (one socket per request); bodies by Content-Length, chunked or
// until the server closes; redirects (301 / 302 / 303 → GET, 307 / 308 keep method and body) followed up to 10.
class HttpRequest {
public:
    enum State : uint8_t { Idle, Connecting, Sending, Receiving, Done, Failed };
    using HeaderList = std::vector<std::pair<std::string, std::string>>;

    HttpRequest() = default;
    ~HttpRequest() { abort(); }
    HttpRequest(const HttpRequest&) = delete;
    HttpRequest& operator=(const HttpRequest&) = delete;

    // false (error()) when the URL can't be used or the connection can't start
    bool start(const char* method, const char* url, const HeaderList& headers, const uint8_t* body, size_t n);
    void update();
    void abort();
    State state() const { return state_; }
    bool finished() const { return state_ == Done || state_ == Failed; }
    // the response (state Done)
    int status() const { return status_; }
    const std::string& statusText() const { return statusText_; }
    // the final URL (after redirects)
    const std::string& url() const { return url_; }
    bool redirected() const { return redirects_ > 0; }
    // response headers in arrival order, names in lower case
    const HeaderList& headers() const { return respHeaders_; }
    // a response header ("" when absent; several: joined with ", " like fetch's Headers.get)
    std::string header(const char* name) const;
    const std::vector<uint8_t>& body() const { return body_; }
    std::vector<uint8_t>& body() { return body_; }
    const std::string& error() const { return error_; }

private:
    bool open(const std::string& url);
    void fail(const char* why);
    bool parseHead();
    bool parseBody(bool closed);
    void finish();

    TcpSocket sock_;
    HeaderList reqHeaders_, respHeaders_;
    std::string method_, url_, host_, path_, statusText_, error_;
    std::vector<uint8_t> reqBody_, out_, in_, body_;
    size_t outAt_ = 0;
    int64_t contentLength_ = -1;
    int status_ = 0;
    int redirects_ = 0;
    uint16_t port_ = 0;
    State state_ = Idle;
    bool headDone_ = false, chunked_ = false, noBody_ = false;
};

// helpers (also used by tests)
void sha1(const uint8_t* data, size_t n, uint8_t out[20]);
std::string base64(const uint8_t* data, size_t n);

}  // namespace net
}  // namespace dsk
