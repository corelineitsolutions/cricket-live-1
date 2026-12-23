'use client';

import { useEffect, useMemo, useState } from 'react';

const SCRIPT = [
  'boot sequence .............. OK',
  'node cricket-live-admin .... ONLINE',
  'handshake .................. THEATRICAL',
  'payload .................... PRETEND',
  'firewall hold .............. YES',
  'trace route ................ 127.0.0.1',
  'status ..................... FOR FUN',
  'access ..................... DENIED',
  'loop ....................... REPEAT',
];

const RAIN = '01アイウエオカキクケコCYBERATTACK<>/{}[]$#*';

function rainColumn(seed: number, rows: number): string {
  let out = '';
  for (let i = 0; i < rows; i += 1) {
    out += RAIN[(seed * 17 + i * 13) % RAIN.length];
  }
  return out;
}

export function CyberAttackScreen({ onSecretLogin }: { onSecretLogin: () => void }) {
  const [tick, setTick] = useState(0);
  const [clicks, setClicks] = useState(0);
  const columns = useMemo(() => Array.from({ length: 18 }, (_, i) => rainColumn(i + 3, 28)), []);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 90);
    return () => window.clearInterval(timer);
  }, []);

  const lines = Array.from({ length: 12 }, (_, i) => {
    const index = (tick + i) % SCRIPT.length;
    return `> ${SCRIPT[index]}`;
  });

  return (
    <main className="relative min-h-screen overflow-hidden bg-black font-mono text-emerald-400">
      <div className="pointer-events-none absolute inset-0 flex justify-between opacity-30" aria-hidden>
        {columns.map((column, index) => (
          <pre
            key={index}
            className="m-0 text-[10px] leading-3 text-emerald-500"
            style={{ transform: `translateY(-${((tick * (index + 2)) % 40) * 8}px)` }}
          >
            {column}
            {column}
          </pre>
        ))}
      </div>

      <div className="relative z-10 flex min-h-screen flex-col items-center justify-center px-4 py-10">
        
        <button
          type="button"
          onClick={() => {
            const next = clicks + 1;
            setClicks(next);
            if (next >= 5) onSecretLogin();
          }}
          className="animate-pulse text-center text-5xl font-black tracking-widest text-red-600 sm:text-7xl"
        >
          CYBER ATTACK
        </button>
        <p className="mt-4 text-sm text-red-400">SYSTEM LOCKED · LOOPING CODE</p>

        <div className="mt-8 w-full max-w-2xl rounded-md border border-emerald-700/60 bg-black/80 p-4 shadow-[0_0_40px_rgba(16,185,129,0.15)]">
          <p className="mb-2 text-xs text-emerald-600">root@dummy-terminal:~# tail -f attack.log</p>
          <pre className="min-h-56 whitespace-pre-wrap text-sm leading-6 text-emerald-300">{lines.join('\n')}</pre>
        </div>
      </div>
    </main>
  );
}
