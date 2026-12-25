#!/usr/bin/env python3
"""Runs benchmark executables in turns on one core, and prints the best time (ms) of each workload.

./bench/compare.py ROUNDS NAME=EXECUTABLE... (the ratios are to the first one)
"""
import subprocess
import sys

rounds, programs = int(sys.argv[1]), [word.split("=") for word in sys.argv[2:]]
best, hashes = {}, set()
for _ in range(rounds):
    for name, path in programs:
        output = subprocess.run(["taskset", "-c", "0", path], capture_output=True, text=True, check=True).stdout
        for line in output.splitlines():
            workload, value, *_ = line.split("\t")
            if workload == "hash":
                hashes.add(value)
                continue
            times = best.setdefault(workload, {})
            times[name] = min(times.get(name, float("inf")), float(value))
print("every output is the same" if len(hashes) == 1 else f"THE OUTPUTS DIFFER: {hashes}")
print(f"{'':24}" + "".join(f"{name:>20}" for name, _ in programs))
first = programs[0][0]
for workload, times in best.items():
    cells = "".join(f"{times[name]:>12.3f} {times[name] / times[first]:>6.2f}x" for name, _ in programs)
    print(f"{workload:24}{cells}")
