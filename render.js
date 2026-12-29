'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const test = require('./api/test');

http.createServer((req, res) => {
    if (req.url.startsWith('/api/test')) return test(req, res);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    fs.createReadStream(path.join(__dirname, 'public/index.html')).pipe(res);
}).listen(process.env.PORT || 3000, () => console.log('Test server ready'));
