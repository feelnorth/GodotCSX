# GodotCSX Stage 0 Web build

This directory contains the reproducible managed WebAssembly input used by Stage 0.

The build entry point is `build-stage0.ps1`. It publishes the managed project, copies the generated CoreLib and Mono glue files into the selected output directory, and verifies that `icall-table.h` matches that exact CoreLib.
