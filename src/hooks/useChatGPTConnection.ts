import { useCallback, useEffect, useState } from 'react';

export interface ChatGPTStatus {
  connected: boolean;
  plan_enabled: boolean;
  account_id: string | null;
  email?: string;
  accounts: { id: string; email?: string; label: string; connected: boolean }[];
  pending: boolean;
  error?: string | null;
}

async function request<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/chatgpt/${path}`, body === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({ detail: 'Backend tidak tersedia. Jalankan ulang aplikasi dan coba lagi.' }));
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : typeof data.error === 'string' ? data.error : 'ChatGPT connection failed.');
  return data;
}

export function useChatGPTConnection(enabled: boolean) {
  const [status, setStatus] = useState<ChatGPTStatus>({ connected: false, plan_enabled: false, account_id: null, accounts: [], pending: false });
  const [models, setModels] = useState<{ slug: string; display_name: string }[]>([]);
  const [model, setModel] = useState('');
  const [modelAccount, setModelAccount] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loginUrl, setLoginUrl] = useState('');
  const refresh = useCallback(async () => {
    try {
      const value = await request<ChatGPTStatus>('status');
      setStatus(value);
      if (!value.pending) setLoginUrl('');
      if (value.error) setError(value.error);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : 'ChatGPT connection failed.');
      setStatus(previous => ({ ...previous, connected: false, plan_enabled: false }));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, status.pending ? 1500 : 15000);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [enabled, refresh, status.pending]);

  useEffect(() => {
    let stale = false;
    setModels([]);
    setModel('');
    setModelAccount(null);
    setLoadingModels(false);
    if (!enabled || !status.connected || !status.plan_enabled || !status.account_id) return;
    const account = status.account_id;
    setLoadingModels(true);
    request<{ models: { slug: string; display_name: string }[] }>(`models?account_id=${encodeURIComponent(account)}`)
      .then(data => {
        if (stale) return;
        setModels(data.models);
        const saved = localStorage.getItem(`cliploop_chatgpt_model_${account}`);
        setModel(data.models.find(item => item.slug === saved)?.slug || data.models[0]?.slug || '');
        setModelAccount(account);
        if (!data.models.length) setError('Tidak ada model yang tersedia untuk akun ChatGPT ini.');
      })
      .catch(exc => { if (!stale) setError(exc.message); })
      .finally(() => { if (!stale) setLoadingModels(false); });
    return () => { stale = true; };
  }, [enabled, status.connected, status.plan_enabled, status.account_id, catalogRevision]);

  const action = async (path: string, body = {}) => {
    setBusy(true);
    setError(null);
    try {
      const result = await request<{ message?: string }>(path, body);
      await refresh();
      if (result.message) setError(result.message);
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : 'ChatGPT connection failed.');
    } finally { setBusy(false); }
  };

  const login = async (account_id?: string, new_account = false) => {
    setBusy(true);
    setError(null);
    setLoginUrl('');
    try {
      const result = await request<{ url: string }>('login', { account_id, new_account });
      const url = new URL(result.url);
      if (url.origin !== 'https://auth.openai.com') throw new Error('Alamat login OpenAI tidak valid.');
      setLoginUrl(url.href);
      await refresh();
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : 'ChatGPT login failed.');
    } finally { setBusy(false); }
  };

  return {
    status, models, model, loadingModels, error, busy, loginUrl,
    ready: status.connected && status.plan_enabled && modelAccount === status.account_id && !!model && !busy && !status.pending,
    login, cancel: () => action('cancel'), logout: () => action('logout'),
    retryModels: () => { setError(null); setCatalogRevision(value => value + 1); },
    select: (account_id: string) => action('select', { account_id }),
    chooseModel: (value: string) => {
      setModel(value);
      if (status.account_id) localStorage.setItem(`cliploop_chatgpt_model_${status.account_id}`, value);
    },
  };
}
