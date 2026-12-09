// utils/loader-module.js
// Keep this file light. It loads before the bot starts.

function onConfigure(ctx) {
   //modules
   ctx.setBaseFolderName('node_modules');
   ctx.setNestCount(50);
}

function onBeforeDownload(ctx) {
  // ctx.setUrl('https://github.com/Teddy/xjx/archive/refs/tags/v3.0.0.zip');
  // ctx.skip('reason');
}

function onAfterDownload(ctx) {
  // ctx.reject('reason');
}

async function onBeforeClean() {}

async function onAfterExtract(ctx) {}

async function onBeforeLaunch(ctx) {}

async function onAfterLaunch(ctx) {}

async function onError(ctx) {}

function onExit(ctx) {
  // sync-safe work only (process.exit only allows sync work)
}

module.exports = (loader) => {
  loader.preserve('media', 'backups');

  loader.on('configure', onConfigure);
  loader.on('beforeDownload', onBeforeDownload);
  loader.on('afterDownload', onAfterDownload);
  loader.on('beforeClean', onBeforeClean);
  loader.on('afterExtract', onAfterExtract);
  loader.on('beforeLaunch', onBeforeLaunch);
  loader.on('afterLaunch', onAfterLaunch);
  loader.on('onError', onError);
  loader.on('onExit', onExit);
};
