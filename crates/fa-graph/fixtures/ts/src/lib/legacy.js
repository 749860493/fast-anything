const fs = require('fs');
const { square: sq, cube } = require('./math');
const path = require('path');

let cache = {};

function load(name) {
  const full = path.join(__dirname, name);
  if (cache[name]) return cache[name];
  cache[name] = fs.readFileSync(full, 'utf8');
  return cache[name];
}

exports.run = function run(n) {
  return sq(n) + cube(n) + load('a.txt').length;
};

module.exports.helper = (x) => x + 1;

function Legacy() {}
Legacy.prototype.go = function () {
  return load('go');
};
Legacy.build = function () {
  return new Legacy();
};
