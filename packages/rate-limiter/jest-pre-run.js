// Workaround for Node.js 25+ native Web Storage API issue in Jest
delete global.localStorage;
delete global.sessionStorage;

require('jest/bin/jest');
