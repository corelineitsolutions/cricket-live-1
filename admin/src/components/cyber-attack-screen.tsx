'use client';

import { useEffect, useMemo, useState } from 'react';

const SCRIPT = [
  'BREACH DETECTED .............. RED',
  'ADMIN GATE ................... LOCKED',
  'SESSION VAULT ................ SEALED',
  'PACKET STORM ................. LOOP',
  'FIREWALL ..................... SCREAMING',
  'TRACE ........................ 0.0.0.0',
  'OVERRIDE ..................... DENIED',
  'CORE ......................... UNSTABLE',
  'SIGNAL ....................... HOSTILE',
  'LOOP ......................... AGAIN',
];

const HEX = ['0xA91F', '0x44C0', '0xFF01', '0x19BE', '0xDEAD', '0xBEEF', '0xC0DE', '0xF00D'];
const RAIN = '01アイウエオカキクケコCYBERATTACK<>/{}[]$#*';

function rainColumn(seed: number, rows: number): string {
  let out = '';
  for (let i = 0; i < rows; i += 1) {
    out += `${RAIN[(seed * 17 + i * 13) % RAIN.length]}\n`;
  }
  return out;
}

export function CyberAttackScreen({ onSecretLogin }: { onSecretLogin: () => void }) {
  const [tick, setTick] = useState(0);
  const [clicks, setClicks] = useState(0);
  const columns = useMemo(() => Array.from({ length: 22 }, (_, i) => rainColumn(i + 3, 36)), []);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 70);
    return () => window.clearInterval(timer);
  }, []);

  const lines = Array.from({ length: 14 }, (_, i) => {
    const index = (tick + i) % SCRIPT.length;
    const hex = HEX[(tick + i) % HEX.length];
    return `${hex}  ${SCRIPT[index]}`;
  });
  const glitch = tick % 7 === 0;

  return (
    <main className="cyber-root relative min-h-screen overflow-hidden bg-black font-mono text-red-500">
      <style>{`
        .cyber-root { animation: cyber-flicker 2.4s infinite; }
        .cyber-scan {
          background: repeating-linear-gradient(
            to bottom,
            rgba(255,0,0,0.08) 0px,
            rgba(255,0,0,0.08) 1px,
            transparent 2px,
            transparent 4px
          );
        }
        .cyber-glitch { text-shadow: 4px 0 #00fff2, -4px 0 #ff003c; }
        .cyber-shake { animation: cyber-shake 0.18s infinite; }
        .cyber-marquee { display: inline-block; animation: cyber-marquee 8s linear infinite; }
        @keyframes cyber-flicker {
          0%, 100% { filter: brightness(1); }
          8% { filter: brightness(1.35); }
          9% { filter: brightness(0.55); }
          10% { filter: brightness(1.1); }
          42% { filter: brightness(0.8); }
        }
        @keyframes cyber-marquee {
          0% { transform: translateX(0); }
          100% { transform: translateX(-50%); }
        }
        @keyframes cyber-shake {
          0% { transform: translate(0, 0); }
          25% { transform: translate(-3px, 1px); }
          50% { transform: translate(3px, -1px); }
          75% { transform: translate(-2px, -1px); }
          100% { transform: translate(0, 0); }
        }
      `}</style>

      <div className="pointer-events-none absolute inset-0 cyber-scan" aria-hidden />
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_20%,rgba(0,0,0,0.88)_100%)]" aria-hidden />

      <div className="pointer-events-none absolute inset-0 flex justify-between opacity-40" aria-hidden>
        {columns.map((column, index) => (
          <pre
            key={index}
            className="m-0 text-[11px] leading-3 text-red-700"
            style={{ transform: `translateY(-${((tick * (index + 3)) % 48) * 10}px)` }}
          >
            {column}
            {column}
          </pre>
        ))}
      </div>

      <div className="relative z-10 flex min-h-screen flex-col">
        <div className="overflow-hidden border-y border-red-700 bg-red-700 py-1 text-black">
          <p className="cyber-marquee whitespace-nowrap text-xs font-black tracking-[0.35em]">
            {'⚠ CYBER ATTACK  ⚠ SYSTEM BREACH  ⚠ CYBER ATTACK  ⚠ SYSTEM BREACH  ⚠ '.repeat(8)}
          </p>
        </div>

        <div className="flex flex-1 flex-col items-center justify-center px-4 py-8">
          <p className="mb-2 text-[11px] tracking-[0.55em] text-red-400">UNAUTHORIZED SIGNAL</p>
          <button
            type="button"
            onClick={() => {
              const next = clicks + 1;
              setClicks(next);
              if (next >= 5) onSecretLogin();
            }}
            className={`text-center text-6xl font-black tracking-[0.18em] text-red-600 sm:text-8xl ${glitch ? 'cyber-glitch cyber-shake' : ''}`}
          >
            CYBER ATTACK
          </button>
          <p className="mt-3 text-sm tracking-[0.4em] text-red-300">ADMIN PANEL UNDER ATTACK</p>

          <div className="mt-8 grid w-full max-w-5xl grid-cols-1 gap-3 lg:grid-cols-[1.1fr_0.9fr]">
            <div className="border border-red-700 bg-black/85 p-4 shadow-[0_0_50px_rgba(220,38,38,0.35)]">
              <p className="mb-2 text-xs tracking-widest text-red-500">INTRUSION LOG // LOOP</p>
              <pre className="min-h-64 whitespace-pre-wrap text-sm leading-6 text-red-300">{lines.join('\n')}</pre>
            </div>
            <div className="grid grid-cols-2 gap-3">
              {[
                ['THREAT', 'CRITICAL'],
                ['NODES', 'COMPROMISED'],
                ['ACCESS', 'DENIED'],
                ['MODE', 'HOSTILE'],
              ].map(([label, value]) => (
                <div key={label} className="border border-red-800 bg-red-950/40 p-4">
                  <p className="text-[10px] tracking-[0.3em] text-red-500">{label}</p>
                  <p className="mt-2 text-lg font-black text-red-300">{value}</p>
                </div>
              ))}
              <div className="col-span-2 border border-red-800 bg-black/80 p-4">
                <p className="text-[10px] tracking-[0.3em] text-red-500">MEMORY DUMP</p>
                <pre className="mt-2 whitespace-pre-wrap text-xs leading-5 text-red-400">
                  {HEX.map((hex, i) => `${hex}${(tick + i).toString(16).padStart(4, '0')}  ${RAIN.slice(i, i + 12)}`).join('\n')}
                </pre>
              </div>
            </div>
          </div>
        </div>

        <div className="overflow-hidden border-y border-red-700 bg-red-700 py-1 text-black">
          <p className="cyber-marquee whitespace-nowrap text-xs font-black tracking-[0.35em]">
            {'⚠ DO NOT CLOSE  ⚠ LOOP ACTIVE  ⚠ DO NOT CLOSE  ⚠ LOOP ACTIVE  ⚠ '.repeat(8)}
          </p>
        </div>
      </div>
    </main>
  );
}
