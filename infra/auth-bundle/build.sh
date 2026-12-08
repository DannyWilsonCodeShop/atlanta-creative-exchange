#!/bin/sh
set -e
cd "$(dirname "$0")"
mkdir -p ../../assets
npx esbuild ace-auth.mjs --bundle --minify --format=iife --target=es2019 --outfile=../../assets/ace-auth.js
