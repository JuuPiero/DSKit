// Local HTTP server for tests/http_test.cpp: node tests/http_server.mjs <http_test executable>
import http from 'node:http';
import { spawn } from 'node:child_process';

const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
        if (req.url === '/len') { res.setHeader('X-Test', ['a', 'b']); res.setHeader('Content-Length', 12); res.end(req.method === 'HEAD' ? undefined : 'hello length'); }
        else if (req.url === '/chunked') { res.write('part1-'); setTimeout(() => { res.write('part2-'); setTimeout(() => res.end('part3'), 20); }, 20); }
        else if (req.url === '/close') { res.shouldKeepAlive = false; res.useChunkedEncodingByDefault = false; res.writeHead(200, { Connection: 'close' }); res.end('y'.repeat(200000)); }
        else if (req.url === '/echo') { res.writeHead(201); res.end(`${req.method} ${req.headers['content-type']} ${req.headers['x-token']} ${data}`); }
        else if (req.url === '/redir') { res.writeHead(302, { Location: '/len' }); res.end(); }
        else if (req.url === '/see-other') { res.writeHead(303, { Location: '/method' }); res.end(); }
        else if (req.url === '/method') { res.end(req.method); }
        else { res.writeHead(404); res.end('nope'); }
    });
});
server.listen(0, '127.0.0.1', () => {
    const p = spawn(process.argv[2], [String(server.address().port)], { stdio: 'inherit' });
    p.on('exit', (code) => { server.close(); process.exit(code ?? 1); });
});
