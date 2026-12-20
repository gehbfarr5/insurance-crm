import { useEffect, useState } from 'react';
import { identityHint } from '../lib/customer-identity.js';
import { api } from '../api.js';
import { inputCls } from '../lib/ui.js';
export interface PersonRef {
  id: string;
  name: string;
  phone?: string;
  hint?: string;
}

export function CustomerPicker({
  person,
  onChange,
}: {
  person: PersonRef | null;
  onChange: (c: PersonRef | null) => void;
}) {
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Array<PersonRef & { hint: string }>>([]);
  const [status, setStatus] = useState('');
  useEffect(() => {
    setMatches([]);
    if (person || !query.trim()) {
      setStatus('');
      return;
    }
    let active = true;
    setStatus('正在查找…');
    const timer = window.setTimeout(() => {
      api
        .searchCustomers({ query: query.trim(), limit: 15 })
        .then((r) => {
          if (!active) return;
          setMatches(
            r.customers.map((c) => ({
              id: c.id,
              name: c.name,
              phone: c.primary_phone ?? undefined,
              hint: identityHint(c.id, c.primary_phone, r.customers.map(x => x.id)),
            })),
          );
          setStatus(r.truncated ? '请补充姓名或电话以缩小范围。' : r.customers.length ? '' : '未找到客户');
        })
        .catch((e: Error) => {
          if (active) setStatus(e.message);
        });
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, person]);
  return (
    <div className="crm-picker">
      {person ? (
        <p>
          {person.name} <small>{person.hint || identityHint(person.id, person.phone)}</small>{' '}
          <button
            type="button"
            className="crm-link"
            onClick={() => {
              setQuery('');
              onChange(null);
            }}
          >
            更换客户
          </button>
        </p>
      ) : (
        <>
          <input
            aria-label="查找关联客户"
            className={inputCls}
            type="search"
            placeholder="输入姓名或电话"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {status && <small role="status">{status}</small>}
          {matches.map((c) => (
            <button
              type="button"
              className="crm-picker-row"
              key={c.id}
              onClick={() => onChange(c)}
            >
              {c.name}
              <small>{c.hint}</small>
            </button>
          ))}
        </>
      )}
    </div>
  );
}
