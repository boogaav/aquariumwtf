interface Props {
  killerName: string;
  kills: number;
  weight: number;
  onPlayAgain: () => void;
  onSpectate: () => void;
}

/**
 * Shown when you die. Your SOL was taken by whoever ate you — to play again you
 * make a fresh deposit on the entry screen, or sit out as a spectator.
 */
export default function DeathScreen({ killerName, kills, weight, onPlayAgain, onSpectate }: Props) {
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center pointer-events-auto"
      style={{ background: 'radial-gradient(ellipse at center, rgba(59,10,10,0.92) 0%, rgba(26,5,5,0.92) 100%)' }}>
      <div className="text-8xl mb-4">💀</div>
      <h1 className="text-4xl font-mono font-bold text-red-400 mb-2">You were eaten</h1>
      {killerName && (
        <p className="text-zinc-400 font-mono text-lg mb-1">
          by <span className="text-red-300 font-bold">{killerName}</span> — they took your SOL
        </p>
      )}
      <p className="text-zinc-500 font-mono text-sm mb-1">
        Kills: <span className="text-zinc-300 font-bold">{kills}</span>
      </p>
      <p className="text-zinc-500 font-mono text-sm mb-4">
        Final size: <span className="text-amber-400 font-bold">{weight.toFixed(1)}</span>
      </p>

      <div className="flex gap-4 mt-2">
        <button
          onClick={onPlayAgain}
          className="px-8 py-3 rounded-lg bg-red-600 hover:bg-red-500 border border-red-500 text-white font-mono font-bold text-lg transition-colors"
        >
          💧 Deposit &amp; play again
        </button>
        <button
          onClick={onSpectate}
          className="px-8 py-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-600 text-zinc-200 font-mono font-bold text-lg transition-colors"
        >
          Watch →
        </button>
      </div>
      <p className="font-mono text-xs mt-3 text-zinc-500">
        A fresh deposit spawns a new fish — cash out next time before you get eaten.
      </p>
    </div>
  );
}
