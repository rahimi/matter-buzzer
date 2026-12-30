#!/usr/bin/env node
// Maintenance controller for the battery powered door opener. See README.md.
process.umask(0o077); // before anything can create a file

const { main } = await import("./lib/cli.js");
await main(process.argv.slice(2));
