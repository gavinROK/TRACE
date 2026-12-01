#!/usr/bin/env node
import { run } from "./cli";

void run(process.argv.slice(2)).then((code) => {
  // -1: serving over stdio; the transport keeps the process alive until the client closes it.
  if (code >= 0) process.exitCode = code;
});
