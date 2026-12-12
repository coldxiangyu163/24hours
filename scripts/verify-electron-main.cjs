'use strict';

const { app } = require('electron');
const { runSingleRuntimeCheck } = require('./runtime-smoke.cjs');

app.whenReady().then(() => runSingleRuntimeCheck('electron-main')).then(result => {
  console.log('SMOKE_RESULT:' + JSON.stringify(result));
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
