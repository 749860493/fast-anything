// Run from the unpacked package root, using the normal package entry point.
const debug = require('./');
debug.disable();

function handle() {
  const log = debug('shipping:request');
  log('shipping request');
  return log.namespace + (log.enabled ? ':on' : ':off');
}

exports.handle = handle;

if (require.main === module) {
  require('node:http')
    .createServer((req, res) => {
      res.end(req.url === '/health' ? 'ready' : handle());
    })
    .listen(Number(process.env.PORT), '127.0.0.1');
}
