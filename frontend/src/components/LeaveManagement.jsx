import React, { useState, useEffect } from 'react';

const LEAVE_TYPE_OPTIONS = [
  { value: 'annual', label: '🏖️ إجازة سنوية (بأجر)', defaultPaid: true, isHalfDay: false },
  { value: 'casual', label: '🕒 إجازة عارضة (بأجر)', defaultPaid: true, isHalfDay: false },
  { value: 'sick', label: '🏥 إجازة مرضية (بأجر)', defaultPaid: true, isHalfDay: false },
  { value: 'unpaid', label: '💸 إجازة بدون أجر (تُخصم من الراتب)', defaultPaid: false, isHalfDay: false },
  { value: 'half_day_late', label: '🕐 إذن نص يوم (حضور متأخر)', defaultPaid: true, isHalfDay: true },
  { value: 'half_day_early', label: '🕒 إذن نص يوم (انصراف مبكر)', defaultPaid: true, isHalfDay: true }
];

const LEAVE_LABELS = {
  annual: 'إجازة سنوية',
  casual: 'إجازة عارضة',
  sick: 'إجازة مرضية',
  unpaid: 'إجازة بدون أجر',
  half_day_late: 'إذن نص يوم (حضور متأخر)',
  half_day_early: 'إذن نص يوم (انصراف مبكر)'
};

export default function LeaveManagement({ currentUser, onPendingCountChange }) {
  const isEmployee = currentUser?.role === 'representative';
  const isManager = currentUser?.role === 'manager';

  const [leaves, setLeaves] = useState([]);
  const [policyDays, setPolicyDays] = useState([]);
  const [reps, setReps] = useState([]);
  const [statusFilter, setStatusFilter] = useState(isEmployee ? 'policy' : 'pending');
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState(null);

  const todayStr = new Date().toISOString().slice(0, 10);

  // New leave request form state
  const [showRequestModal, setShowRequestModal] = useState(false);
  const [reqRepId, setReqRepId] = useState(isEmployee ? String(currentUser.id) : '');
  const [reqType, setReqType] = useState('annual');
  const [reqIsPaid, setReqIsPaid] = useState(true);
  const [reqStartDate, setReqStartDate] = useState(todayStr);
  const [reqEndDate, setReqEndDate] = useState(todayStr);
  const [reqPermMinutes, setReqPermMinutes] = useState(240);
  const [reqReason, setReqReason] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Manager decision modal state
  const [decisionTarget, setDecisionTarget] = useState(null); // { leave, action: 'approve' | 'reject' }
  const [decisionNote, setDecisionNote] = useState('');
  const [deciding, setDeciding] = useState(false);

  const loadLeaves = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      const policyParams = new URLSearchParams();
      if (isEmployee && currentUser?.id) {
        params.append('rep_id', currentUser.id);
        policyParams.append('rep_id', currentUser.id);
      }
      if (statusFilter !== 'all' && statusFilter !== 'policy') {
        params.append('status', statusFilter);
      }
      params.append('t', Date.now());
      policyParams.append('t', Date.now());

      const [leavesRes, policyRes] = await Promise.all([
        fetch(`/api/leaves?${params.toString()}`),
        fetch(`/api/leaves/policy-days?${policyParams.toString()}`)
      ]);
      if (leavesRes.ok) {
        setLeaves(await leavesRes.json());
      }
      if (policyRes.ok) {
        setPolicyDays(await policyRes.json());
      }
      if (typeof onPendingCountChange === 'function') {
        onPendingCountChange();
      }
    } catch (err) {
      console.error('Failed to load leaves:', err);
    } finally {
      setLoading(false);
    }
  };

  const loadReps = async () => {
    if (isEmployee) return;
    try {
      const res = await fetch('/api/reps');
      if (res.ok) {
        setReps(await res.json());
      }
    } catch (err) {
      console.error('Failed to load reps:', err);
    }
  };

  useEffect(() => {
    loadLeaves();
  }, [statusFilter, currentUser?.id]);

  useEffect(() => {
    loadReps();
  }, []);

  const handleTypeChange = (val) => {
    setReqType(val);
    const meta = LEAVE_TYPE_OPTIONS.find(t => t.value === val);
    if (meta) setReqIsPaid(meta.defaultPaid);
  };

  const isHalfDayType = reqType === 'half_day_late' || reqType === 'half_day_early';

  const handleCreateLeave = async (e) => {
    e.preventDefault();
    const targetRepId = isEmployee ? currentUser?.id : reqRepId;
    if (!targetRepId) {
      return setNotice({ ok: false, text: 'يرجى اختيار الموظف أولاً' });
    }
    setSubmitting(true);
    setNotice(null);
    try {
      const res = await fetch('/api/leaves', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': currentUser?.role || 'employee',
          'x-user-id': currentUser?.id || ''
        },
        body: JSON.stringify({
          rep_id: targetRepId,
          leave_type: reqType,
          is_paid: reqIsPaid,
          start_date: reqStartDate,
          end_date: isHalfDayType ? reqStartDate : (reqEndDate || reqStartDate),
          permission_minutes: isHalfDayType ? Number(reqPermMinutes) || 240 : 0,
          reason: reqReason,
          requested_by_role: currentUser?.role || 'employee'
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice({ ok: false, text: data.error || 'فشل إرسال طلب الإجازة' });
      } else {
        setShowRequestModal(false);
        setReqReason('');
        setNotice({ ok: true, text: data.message });
        await loadLeaves();
      }
    } catch (err) {
      setNotice({ ok: false, text: 'تعذر الاتصال بالسيرفر' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleExecuteDecision = async (e) => {
    e.preventDefault();
    if (!decisionTarget) return;
    const { leave, action } = decisionTarget;
    setDeciding(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/leaves/${leave.id}/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': currentUser?.role || '',
          'x-user-id': currentUser?.id || ''
        },
        body: JSON.stringify({
          decision_note: decisionNote,
          reviewed_by_name: currentUser?.name || currentUser?.username || 'المدير'
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice({ ok: false, text: data.error || 'فشل تنفيذ القرار' });
      } else {
        setDecisionTarget(null);
        setDecisionNote('');
        setNotice({ ok: true, text: data.message });
        await loadLeaves();
      }
    } catch (err) {
      setNotice({ ok: false, text: 'تعذر الاتصال بالسيرفر' });
    } finally {
      setDeciding(false);
    }
  };

  const handleDeleteLeave = async (leave) => {
    const confirmText = leave.status === 'approved'
      ? `هل تريد حذف إجازة "${leave.rep_name}" المعتمدة وإزالة أيامها من جدول البصمة؟`
      : 'هل أنت متأكد من إلغاء طلب الإجازة هذا؟';
    if (!window.confirm(confirmText)) return;
    try {
      const res = await fetch(`/api/leaves/${leave.id}`, {
        method: 'DELETE',
        headers: {
          'x-user-role': currentUser?.role || '',
          'x-user-id': currentUser?.id || ''
        }
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice({ ok: false, text: data.error || 'فشل حذف الطلب' });
      } else {
        setNotice({ ok: true, text: data.message });
        await loadLeaves();
      }
    } catch (err) {
      setNotice({ ok: false, text: 'تعذر الاتصال بالسيرفر' });
    }
  };

  const filteredLeaves = leaves.filter(l => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.trim().toLowerCase();
    return (
      (l.rep_name && l.rep_name.toLowerCase().includes(q)) ||
      (l.rep_code && String(l.rep_code).toLowerCase().includes(q)) ||
      (l.reason && l.reason.toLowerCase().includes(q))
    );
  });

  const pendingCount = leaves.filter(l => l.status === 'pending').length;
  const approvedCount = leaves.filter(l => l.status === 'approved').length;
  const filteredPolicyDays = policyDays.filter(p => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.trim().toLowerCase();
    return (
      (p.rep_name && p.rep_name.toLowerCase().includes(q)) ||
      (p.rep_code && String(p.rep_code).toLowerCase().includes(q)) ||
      (p.date && p.date.includes(q))
    );
  });
  const unrequestedPolicyCount = policyDays.filter(p => p.leave_status !== 'pending').length;

  const openLeaveModalForDay = (repId, dateStr) => {
    setReqRepId(String(repId || currentUser?.id || ''));
    setReqType('annual');
    setReqIsPaid(true);
    setReqStartDate(dateStr);
    setReqEndDate(dateStr);
    setReqReason('طلب إجازة عن يوم غياب (لائحة)');
    setShowRequestModal(true);
  };

  return (
    <div style={{ padding: '1rem', direction: 'rtl' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.25rem', background: 'var(--bg-secondary, #1e293b)', padding: '1.25rem 1.5rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)' }}>
        <div>
          <h3 style={{ margin: 0, color: '#f8fafc', fontWeight: '800', display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            🏖️ {isEmployee ? 'طلبات الإجازات الخاصة بي' : 'إدارة طلبات الإجازات وموافقة المدير'}
          </h3>
          <span style={{ fontSize: '0.85rem', color: '#94a3b8' }}>
            {isEmployee
              ? 'قدّم طلب إجازة وتابع حالة موافقة المدير مباشرة'
              : 'مراجعة واعتماد إجازات الموظفين — الإجازة المعتمدة بأجر لا تخصم في البصمة والمرتبات، وبدون أجر تُحسب غياباً.'}
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            setReqRepId(isEmployee ? String(currentUser?.id || '') : '');
            setReqType('annual');
            setReqIsPaid(true);
            setReqStartDate(todayStr);
            setReqEndDate(todayStr);
            setReqReason('');
            setShowRequestModal(true);
          }}
          style={{ padding: '0.7rem 1.25rem', background: 'linear-gradient(135deg, #0ea5e9, #2563eb)', color: '#fff', border: 'none', borderRadius: '12px', fontSize: '0.9rem', fontWeight: '800', cursor: 'pointer', boxShadow: '0 4px 14px rgba(14,165,233,0.35)' }}
        >
          ➕ طلب إجازة جديد
        </button>
      </div>

      {notice && (
        <div style={{ background: notice.ok ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)', border: `1px solid ${notice.ok ? '#10b981' : '#ef4444'}`, color: notice.ok ? '#86efac' : '#fca5a5', padding: '0.75rem 1.25rem', borderRadius: '14px', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '1.25rem' }}>
          {notice.ok ? '✅' : '⚠️'} {notice.text}
        </div>
      )}

      {unrequestedPolicyCount > 0 && (
        <div style={{ background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.45)', color: '#fecaca', padding: '0.85rem 1.25rem', borderRadius: '14px', fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
          <span>
            {isEmployee
              ? `🚨 تنبيه: لديك (${unrequestedPolicyCount}) يوم/أيام بدون حضور مسجلة عليك «لائحة» لعدم تقديم طلب إجازة — قدم طلب إجازة لإزالتها بعد موافقة المدير.`
              : `🚨 يوجد (${policyDays.length}) يوم غياب بدون طلب إجازة معتمد («لائحة») للموظفين في الشهر الحالي (منها ${unrequestedPolicyCount} بدون تقديم طلب).`}
          </span>
          {statusFilter !== 'policy' && (
            <button
              type="button"
              onClick={() => setStatusFilter('policy')}
              style={{ padding: '0.4rem 0.85rem', background: '#dc2626', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.82rem' }}
            >
              عرض أيام اللائحة
            </button>
          )}
        </div>
      )}

      {/* Filter Tabs */}
      <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.25rem', borderRadius: '20px', border: '1px solid var(--border-color, #334155)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1.25rem' }}>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            {[
              { id: 'policy', label: `🚨 أيام اللائحة (${policyDays.length})` },
              { id: 'pending', label: `⏳ بانتظار الموافقة${statusFilter === 'all' ? ` (${pendingCount})` : ''}` },
              { id: 'approved', label: `✅ المعتمدة${statusFilter === 'all' ? ` (${approvedCount})` : ''}` },
              { id: 'rejected', label: '❌ المرفوضة' },
              { id: 'all', label: '📋 كل الطلبات' }
            ].map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                style={{
                  padding: '0.5rem 0.95rem',
                  borderRadius: '10px',
                  border: 'none',
                  fontWeight: 'bold',
                  cursor: 'pointer',
                  background: statusFilter === tab.id ? (tab.id === 'policy' ? '#dc2626' : '#2563eb') : '#1e293b',
                  color: '#fff',
                  fontSize: '0.85rem'
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {!isEmployee && (
            <input
              type="text"
              className="input-field"
              placeholder="🔍 بحث باسم الموظف أو التاريخ..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{ minWidth: '220px', background: '#1e293b', color: '#f8fafc', padding: '0.5rem 0.75rem' }}
            />
          )}
        </div>

        {loading ? (
          <div style={{ padding: '2.5rem', textAlign: 'center', color: '#94a3b8' }}>جاري تحميل البيانات... ⏳</div>
        ) : statusFilter === 'policy' ? (
          filteredPolicyDays.length === 0 ? (
            <div style={{ padding: '2.5rem', textAlign: 'center', color: '#4ade80', fontWeight: 'bold' }}>
              ✅ لا توجد أيام «لائحة» (غياب بدون طلب إجازة) مسجلة حالياً!
            </div>
          ) : (
            <div style={{ overflowX: 'auto', borderRadius: '14px', border: '1px solid #334155' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'right', fontSize: '0.88rem' }}>
                <thead>
                  <tr style={{ background: '#1e293b', color: '#f8fafc', borderBottom: '2px solid #334155' }}>
                    {!isEmployee && <th style={{ padding: '0.85rem' }}>الموظف</th>}
                    <th style={{ padding: '0.85rem', textAlign: 'center' }}>تاريخ الغياب</th>
                    <th style={{ padding: '0.85rem', textAlign: 'center' }}>حالة اللائحة</th>
                    <th style={{ padding: '0.85rem', textAlign: 'center' }}>الإجراء المطلوب</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPolicyDays.map((p, idx) => (
                    <tr key={`${p.rep_id}-${p.date}-${idx}`} style={{ borderBottom: '1px solid #334155', background: idx % 2 === 0 ? 'rgba(239,68,68,0.04)' : 'transparent' }}>
                      {!isEmployee && (
                        <td style={{ padding: '0.8rem' }}>
                          <div style={{ fontWeight: '800', color: '#f8fafc' }}>{p.rep_name}</div>
                          <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>كود: {p.rep_code}</div>
                        </td>
                      )}
                      <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: '900', color: '#fca5a5' }}>{p.date}</td>
                      <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                        {p.leave_status === 'pending' ? (
                          <span style={{ padding: '0.25rem 0.7rem', borderRadius: '10px', fontSize: '0.78rem', fontWeight: '800', background: 'rgba(245,158,11,0.16)', color: '#fbbf24' }}>
                            ⏳ تم تقديم طلب — بانتظار موافقة المدير لرفع اللائحة
                          </span>
                        ) : p.leave_status === 'rejected' ? (
                          <span style={{ padding: '0.25rem 0.7rem', borderRadius: '10px', fontSize: '0.78rem', fontWeight: '800', background: 'rgba(239,68,68,0.18)', color: '#f87171' }}>
                            🚨 لائحة (تم رفض الطلب السابق — يُخصم كلائحة)
                          </span>
                        ) : (
                          <span style={{ padding: '0.25rem 0.7rem', borderRadius: '10px', fontSize: '0.78rem', fontWeight: '800', background: 'rgba(239,68,68,0.18)', color: '#f87171' }}>
                            🚨 نازل عليه لائحة — لم يُقدّم طلب إجازة
                          </span>
                        )}
                      </td>
                      <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                        {p.leave_status === 'pending' ? (
                          <button
                            type="button"
                            onClick={() => setStatusFilter('pending')}
                            style={{ padding: '0.35rem 0.75rem', borderRadius: '8px', border: 'none', background: '#d97706', color: '#fff', fontWeight: 'bold', fontSize: '0.78rem', cursor: 'pointer' }}
                          >
                            {isManager ? '📋 مراجعة الطلب المعلق' : '⏳ متابعة الطلب'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => openLeaveModalForDay(p.rep_id, p.date)}
                            style={{ padding: '0.35rem 0.85rem', borderRadius: '8px', border: 'none', background: '#2563eb', color: '#fff', fontWeight: 'bold', fontSize: '0.78rem', cursor: 'pointer' }}
                          >
                            📝 تقديم طلب إجازة لهذا اليوم
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : filteredLeaves.length === 0 ? (
          <div style={{ padding: '2.5rem', textAlign: 'center', color: '#94a3b8' }}>لا توجد طلبات إجازة في هذا القسم.</div>
        ) : (
          <div style={{ overflowX: 'auto', borderRadius: '14px', border: '1px solid #334155' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'right', fontSize: '0.88rem' }}>
              <thead>
                <tr style={{ background: '#1e293b', color: '#f8fafc', borderBottom: '2px solid #334155' }}>
                  {!isEmployee && <th style={{ padding: '0.85rem' }}>الموظف</th>}
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>نوع الإجازة</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>من تاريخ</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>إلى تاريخ</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>المدة</th>
                  <th style={{ padding: '0.85rem' }}>السبب</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>الحالة</th>
                  <th style={{ padding: '0.85rem', textAlign: 'center' }}>الإجراءات</th>
                </tr>
              </thead>
              <tbody>
                {filteredLeaves.map((l, idx) => (
                  <tr key={l.id} style={{ borderBottom: '1px solid #334155', background: idx % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent' }}>
                    {!isEmployee && (
                      <td style={{ padding: '0.8rem' }}>
                        <div style={{ fontWeight: '800', color: '#f8fafc' }}>{l.rep_name}</div>
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>كود: {l.rep_code}</div>
                      </td>
                    )}
                    <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                      <div style={{ fontWeight: 'bold', color: '#e2e8f0' }}>{LEAVE_LABELS[l.leave_type] || l.leave_type}</div>
                      {(l.leave_type === 'half_day_late' || l.leave_type === 'half_day_early') && (
                        <div style={{ fontSize: '0.73rem', color: '#38bdf8', marginTop: '0.15rem' }}>
                          مدة الإذن: {l.permission_minutes || 240} دقيقة ({((l.permission_minutes || 240) / 60).toFixed(1)} س)
                        </div>
                      )}
                      <span style={{
                        display: 'inline-block',
                        marginTop: '0.2rem',
                        fontSize: '0.72rem',
                        padding: '0.15rem 0.5rem',
                        borderRadius: '8px',
                        background: l.is_paid ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)',
                        color: l.is_paid ? '#4ade80' : '#fca5a5'
                      }}>
                        {l.is_paid ? 'بأجر (لا تخصم)' : (l.leave_type === 'half_day_late' || l.leave_type === 'half_day_early') ? 'مخصوم نص يوم' : 'بدون أجر (تُخصم)'}
                      </span>
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: 'bold', color: '#38bdf8' }}>{l.start_date}</td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: 'bold', color: '#38bdf8' }}>{l.end_date}</td>
                    <td style={{ padding: '0.8rem', textAlign: 'center', fontWeight: '800', color: '#f8fafc' }}>
                      {(l.leave_type === 'half_day_late' || l.leave_type === 'half_day_early') ? 'نص يوم' : `${l.days_count} يوم`}
                    </td>
                    <td style={{ padding: '0.8rem', color: '#cbd5e1', maxWidth: '220px' }}>
                      <div>{l.reason || '—'}</div>
                      {l.decision_note && (
                        <div style={{ fontSize: '0.75rem', color: '#fbbf24', marginTop: '0.2rem' }}>ملاحظة المدير: {l.decision_note}</div>
                      )}
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                      <span style={{
                        padding: '0.25rem 0.65rem',
                        borderRadius: '10px',
                        fontSize: '0.78rem',
                        fontWeight: '800',
                        background: l.status === 'approved' ? 'rgba(16,185,129,0.16)' : l.status === 'rejected' ? 'rgba(239,68,68,0.16)' : 'rgba(245,158,11,0.16)',
                        color: l.status === 'approved' ? '#4ade80' : l.status === 'rejected' ? '#f87171' : '#fbbf24'
                      }}>
                        {l.status === 'approved' ? '✅ معتمدة' : l.status === 'rejected' ? '❌ مرفوضة' : '⏳ بانتظار المدير'}
                      </span>
                    </td>
                    <td style={{ padding: '0.8rem', textAlign: 'center' }}>
                      <div style={{ display: 'flex', gap: '0.4rem', justifyContent: 'center', flexWrap: 'wrap' }}>
                        {isManager && l.status === 'pending' && (
                          <>
                            <button
                              type="button"
                              onClick={() => { setDecisionTarget({ leave: l, action: 'approve' }); setDecisionNote(''); }}
                              style={{ padding: '0.35rem 0.65rem', borderRadius: '8px', border: 'none', background: '#16a34a', color: '#fff', fontWeight: 'bold', fontSize: '0.78rem', cursor: 'pointer' }}
                            >
                              ✔️ موافقة
                            </button>
                            <button
                              type="button"
                              onClick={() => { setDecisionTarget({ leave: l, action: 'reject' }); setDecisionNote(''); }}
                              style={{ padding: '0.35rem 0.65rem', borderRadius: '8px', border: 'none', background: '#dc2626', color: '#fff', fontWeight: 'bold', fontSize: '0.78rem', cursor: 'pointer' }}
                            >
                              ✖️ رفض
                            </button>
                          </>
                        )}
                        {(l.status === 'pending' || isManager) && (
                          <button
                            type="button"
                            onClick={() => handleDeleteLeave(l)}
                            style={{ padding: '0.35rem 0.6rem', borderRadius: '8px', border: '1px solid #475569', background: 'transparent', color: '#94a3b8', fontWeight: 'bold', fontSize: '0.75rem', cursor: 'pointer' }}
                          >
                            🗑️ {l.status === 'pending' ? 'إلغاء' : 'حذف'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* MODAL: Request Leave */}
      {showRequestModal && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(6px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1140, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '500px', width: '100%', padding: '1.75rem', border: '1px solid rgba(255,255,255,0.12)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800' }}>🏖️ تقديم طلب إجازة</h3>
              <button onClick={() => setShowRequestModal(false)} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            <form onSubmit={handleCreateLeave} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {!isEmployee && (
                <div>
                  <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>الموظف / السائق:</label>
                  <select className="input-field" value={reqRepId} onChange={(e) => setReqRepId(e.target.value)} required style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }}>
                    <option value="">-- اختر الموظف --</option>
                    {reps.map(r => (
                      <option key={r.id} value={r.id}>{r.name} ({r.code})</option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>نوع الإجازة:</label>
                <select className="input-field" value={reqType} onChange={(e) => handleTypeChange(e.target.value)} style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }}>
                  {LEAVE_TYPE_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>

              {!isEmployee && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', fontSize: '0.88rem', fontWeight: 'bold', color: '#e2e8f0' }}>
                  <input type="checkbox" checked={reqIsPaid} onChange={(e) => setReqIsPaid(e.target.checked)} />
                  <span>{isHalfDayType ? 'إذن بأجر (يعفي من خصم التأخير بدون خصم نص يوم)' : 'إجازة مدفوعة الأجر (لا تخصم من الراتب)'}</span>
                </label>
              )}

              {isHalfDayType ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div>
                    <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>تاريخ الإذن:</label>
                    <input type="date" className="input-field" value={reqStartDate} onChange={(e) => { setReqStartDate(e.target.value); setReqEndDate(e.target.value); }} required style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.6rem' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>مدة السماح بالإذن:</label>
                    <select className="input-field" value={reqPermMinutes} onChange={(e) => setReqPermMinutes(Number(e.target.value))} style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.6rem' }}>
                      <option value={120}>ساعتان (120 دقيقة)</option>
                      <option value={180}>3 ساعات (180 دقيقة)</option>
                      <option value={240}>4 ساعات - نص يوم (240 دقيقة)</option>
                      <option value={300}>5 ساعات (300 دقيقة)</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div>
                    <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>من تاريخ:</label>
                    <input type="date" className="input-field" value={reqStartDate} onChange={(e) => { setReqStartDate(e.target.value); if (reqEndDate < e.target.value) setReqEndDate(e.target.value); }} required style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.6rem' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>إلى تاريخ:</label>
                    <input type="date" className="input-field" min={reqStartDate} value={reqEndDate} onChange={(e) => setReqEndDate(e.target.value)} required style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.6rem' }} />
                  </div>
                </div>
              )}

              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>سبب الإجازة:</label>
                <textarea className="input-field" rows="2" placeholder="اكتب سبب الإجازة أو أي تفاصيل..." value={reqReason} onChange={(e) => setReqReason(e.target.value)} style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button type="submit" disabled={submitting} className="btn btn-primary" style={{ flex: 1, padding: '0.75rem', fontWeight: 'bold', background: '#2563eb' }}>
                  {submitting ? 'جاري الإرسال...' : 'إرسال طلب الإجازة'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setShowRequestModal(false)} style={{ padding: '0.75rem 1.25rem' }}>إلغاء</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: Manager Approve / Reject Decision */}
      {decisionTarget && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.85)', backdropFilter: 'blur(6px)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1150, padding: '1rem' }}>
          <div style={{ background: 'linear-gradient(145deg, #1e293b 0%, #0f172a 100%)', borderRadius: '24px', maxWidth: '460px', width: '100%', padding: '1.75rem', border: '1px solid rgba(255,255,255,0.12)', direction: 'rtl', color: '#f8fafc' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid #334155', paddingBottom: '0.75rem' }}>
              <h3 style={{ margin: 0, fontWeight: '800' }}>
                {decisionTarget.action === 'approve' ? '✔️ تأكيد الموافقة على الإجازة' : '✖️ رفض طلب الإجازة'}
              </h3>
              <button onClick={() => setDecisionTarget(null)} style={{ background: 'none', border: 'none', fontSize: '1.5rem', color: '#94a3b8', cursor: 'pointer' }}>✕</button>
            </div>

            <div style={{ background: 'rgba(255,255,255,0.04)', padding: '0.85rem', borderRadius: '12px', marginBottom: '1rem', fontSize: '0.86rem' }}>
              <div><strong>الموظف:</strong> {decisionTarget.leave.rep_name}</div>
              <div><strong>التاريخ / المدة:</strong> {(decisionTarget.leave.leave_type === 'half_day_late' || decisionTarget.leave.leave_type === 'half_day_early') ? `يوم ${decisionTarget.leave.start_date} (إذن ${decisionTarget.leave.permission_minutes || 240} دقيقة)` : `من ${decisionTarget.leave.start_date} إلى ${decisionTarget.leave.end_date} (${decisionTarget.leave.days_count} يوم)`}</div>
              <div><strong>النوع:</strong> {LEAVE_LABELS[decisionTarget.leave.leave_type]} ({decisionTarget.leave.is_paid ? 'بأجر - لا تخصم' : 'بدون أجر / مخصوم'})</div>
            </div>

            <form onSubmit={handleExecuteDecision} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '0.4rem', fontWeight: 'bold', fontSize: '0.85rem', color: '#cbd5e1' }}>
                  ملاحظة المدير ({decisionTarget.action === 'approve' ? 'اختياري' : 'سبب الرفض'}):
                </label>
                <textarea className="input-field" rows="2" value={decisionNote} onChange={(e) => setDecisionNote(e.target.value)} placeholder="اكتب ملاحظة..." style={{ width: '100%', background: '#0f172a', color: '#f8fafc', padding: '0.65rem' }} />
              </div>

              <div style={{ display: 'flex', gap: '0.75rem' }}>
                <button
                  type="submit"
                  disabled={deciding}
                  className="btn btn-primary"
                  style={{ flex: 1, padding: '0.75rem', fontWeight: 'bold', background: decisionTarget.action === 'approve' ? '#16a34a' : '#dc2626' }}
                >
                  {deciding ? 'جاري التنفيذ...' : decisionTarget.action === 'approve' ? 'اعتماد الإجازة ✔️' : 'تأكيد الرفض ✖️'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setDecisionTarget(null)} style={{ padding: '0.75rem 1.25rem' }}>إلغاء</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
