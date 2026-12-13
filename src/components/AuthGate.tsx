import React, { useEffect, useState } from 'react';
import { ArrowLeft, Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import type { UserProfile } from '../../shared/types.ts';
import { api, setAuthToken } from '../lib/api.ts';
import { StrikeXLogo } from './StrikeXLogo.tsx';

interface AuthGateProps {
  initialMode?: 'login' | 'register';
  onBackHome?: () => void;
  onAuthenticated: (user: UserProfile) => void;
}

export function AuthGate({ initialMode, onBackHome, onAuthenticated }: AuthGateProps) {
  const [mode, setMode] = useState<'login' | 'register'>(initialMode ?? 'register');
  const [hasUsers, setHasUsers] = useState<boolean | null>(null);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .bootstrapStatus()
      .then((res) => {
        setHasUsers(res.hasUsers);
        if (!initialMode) {
          setMode(res.hasUsers ? 'login' : 'register');
        }
      })
      .catch(() => {
        setHasUsers(false);
        if (!initialMode) setMode('register');
      });
  }, [initialMode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res =
        mode === 'register'
          ? await api.register({ email, password, displayName })
          : await api.login({ email, password });
      setAuthToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f4f6fa] text-slate-900 flex items-center justify-center p-6">
      <div className="w-full max-w-4xl grid grid-cols-1 lg:grid-cols-12 border border-slate-200 bg-white rounded-xl overflow-hidden shadow-sm">
        {/* Left: Terminal Identity & Safety Architecture */}
        <div className="lg:col-span-6 p-8 lg:p-10 flex flex-col justify-between border-b lg:border-b-0 lg:border-r border-slate-200 bg-slate-50/70">
          <div>
            {onBackHome && (
              <button
                type="button"
                onClick={onBackHome}
                className="mb-6 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-indigo-600 transition-colors cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to StrikeX Home</span>
              </button>
            )}
            <div className="flex items-center">
              <StrikeXLogo size="lg" />
            </div>

            <h1 className="mt-8 text-2xl font-semibold tracking-tight text-slate-900 leading-snug text-balance">
              Personal NSE &amp; BSE Options Trading Terminal
            </h1>
            <p className="mt-3 text-sm text-slate-600 leading-relaxed">
              Direct Fyers API v3 live market data &amp; execution paired with isolated paper trading,
              synchronized dual charts, multi-level price ladder, strategy payoff builder, IV
              curves, and server-side OCO bracket orchestration.
            </p>

            <div className="mt-8 space-y-3 text-xs text-slate-700">
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                <span>
                  Starts in Paper mode by default with strict LIVE unlock confirmation and
                  per-order review before any real-money order leaves the server.
                </span>
              </div>
              <div className="flex items-start gap-2.5">
                <Lock className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                <span>
                  Fyers credentials and daily 2FA tokens are encrypted server-side per user and
                  never exposed to browser storage.
                </span>
              </div>
            </div>
          </div>

          <div className="mt-10 pt-4 border-t border-slate-200 text-xs text-slate-500 flex items-center justify-between font-mono">
            <span>NSE_CM · NSE_FO · BSE_CM · BSE_FO</span>
            <span>Fyers API v3</span>
          </div>
        </div>

        {/* Right: Sign-In / Account Creation Form */}
        <div className="lg:col-span-6 p-8 lg:p-10 flex flex-col justify-center bg-white">
          <div className="flex items-center gap-1 p-1 bg-slate-100 border border-slate-200 rounded-lg mb-6">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setError(null);
              }}
              className={`flex-1 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                mode === 'login'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('register');
                setError(null);
              }}
              className={`flex-1 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                mode === 'register'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              Create Account
            </button>
          </div>

          <h2 className="text-lg font-semibold text-slate-900">
            {mode === 'register' ? 'Initialize Your Trader Vault' : 'Sign In to Your Desk'}
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            {mode === 'register'
              ? 'Each trader profile isolates paper accounts, Fyers tokens, risk limits, and append-only audit logs.'
              : 'Authenticate to restore your persistent paper portfolio, workspaces, and broker vault.'}
          </p>

          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            {mode === 'register' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Trader Name
                </label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ashok Roy"
                  required
                  className="w-full px-3 py-2.5 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Email Address
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="trader@example.com"
                required
                autoComplete="email"
                className="w-full px-3 py-2.5 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Password
              </label>
              <div className="relative">
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === 'register' ? 'Minimum 8 characters' : 'Enter password'}
                  required
                  minLength={8}
                  autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  className="w-full pl-3 pr-10 py-2.5 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/15"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {mode === 'login' && hasUsers === false && (
              <div className="px-3 py-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md flex items-center justify-between gap-2">
                <span>No account exists yet on this server. Create an account first.</span>
                <button
                  type="button"
                  onClick={() => {
                    setMode('register');
                    setError(null);
                  }}
                  className="font-semibold text-indigo-700 hover:underline shrink-0 cursor-pointer"
                >
                  Create Account
                </button>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="px-3 py-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-md"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer shadow-xs"
            >
              {loading
                ? 'Authenticating...'
                : mode === 'register'
                  ? 'Create Account & Continue'
                  : 'Sign In & Continue'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
