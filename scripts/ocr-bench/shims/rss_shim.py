#!/usr/bin/env python3
"""Transparent wrapper placed first on PATH (as `tesseract` / `pdftoppm`): runs the real binary and appends
'<name>\t<peak RSS kB>\t<wall s>' to $OCR_BENCH_RSS_LOG. Lets the harness measure child-process memory of ANY engine."""
import os, resource, subprocess, sys, time
name = os.path.basename(sys.argv[0]); here = os.path.dirname(os.path.realpath(__file__))
real = None
for d in os.environ.get("PATH", "").split(os.pathsep):
    if os.path.realpath(d) == here: continue
    p = os.path.join(d, name)
    if os.access(p, os.X_OK) and not os.path.isdir(p): real = p; break
if not real: sys.exit(127)
t = time.time(); r = subprocess.run([real] + sys.argv[1:])
log = os.environ.get("OCR_BENCH_RSS_LOG")
if log:
    with open(log, "a") as f: f.write(f"{name}\t{resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss}\t{time.time() - t:.3f}\n")
sys.exit(r.returncode)
