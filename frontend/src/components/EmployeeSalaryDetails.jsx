import React, { useState, useEffect } from 'react';

const LEAVE_LABELS = {
  annual: 'إجازة سنوية',
  casual: 'إجازة عارضة',
  sick: 'إجازة مرضية',
  unpaid: 'إجازة بدون أجر',
  half_day_late: 'إذن نص يوم (حضور متأخر)',
  half_day_early: 'إذن نص يوم (انصراف مبكر)'
};

export default function EmployeeSalaryDetails({ repId, initialYear, initialMonth, onClose, onRequestLeave }) {
  const now = new Date();
  const [year, setYear] = useState(initialYear || now.getFullYear());
  const [month, setMonth] = useState(initialMonth || now.getMonth() + 1);
  const [details, setDetails] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const loadDetails = async () => {
    if (!repId) return;
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/payroll/employee-details/${repId}?year=${year}&month=${month}&t=${Date.now()}`);
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'تعذر تحميل تفاصيل الراتب');
      } else {
        setDetails(data);
      }
    } catch (err) {
      setError('تعذر الاتصال بالسيرفر');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDetails();
  }, [repId, year, month]);

  const fmt = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

  const emp = details?.employee;
  const s = details?.summary;
  const payrollItem = details?.payrollItem;

  return (
    <div style={{ direction: 'rtl', color: '#f8fafc' }}>
      {/* Top Toolbar */}
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.85rem',
        background: 'var(--bg-secondary, #1e293b)', padding: '1rem 1.35rem', borderRadius: '18px',
        border: '1px solid var(--border-color, #334155)', marginBottom: '1.25rem'
      }}>
        <div>
          <h3 style={{ margin: 0, fontWeight: 800, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            💵 كشف تفاصيل الراتب والخصومات والسُّلف {emp ? `— ${emp.name} (${emp.code})` : ''}
          </h3>
          <span style={{ fontSize: '0.82rem', color: '#94a3b8' }}>
            {payrollItem
              ? `مسير معتمد/محسوب: ${payrollItem.run_title} (${payrollItem.run_status === 'disbursed' ? '✅ تم الصرف' : '📝 مسودة'})`
              : 'حساب مباشر لحظي للشهر المحدد بناءً على البصمة واللائحة والإجازات والسلف'}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '0.55rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <select
            className="input-field"
            value={month}
            onChange={(e) => setMonth(Number(e.target.value))}
            style={{ background: '#0f172a', color: '#f8fafc', padding: '0.45rem 0.7rem' }}
          >
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(m => (
              <option key={m} value={m}>شهر {m}</option>
            ))}
          </select>
          <input
            type="number"
            className="input-field"
            value={year}
            onChange={(e) => setYear(Number(e.target.value) || now.getFullYear())}
            style={{ width: '90px', background: '#0f172a', color: '#f8fafc', padding: '0.45rem 0.7rem', textAlign: 'center' }}
          />
          <button
            type="button"
            onClick={loadDetails}
            style={{ padding: '0.48rem 0.9rem', borderRadius: '10px', border: 'none', background: '#2563eb', color: '#fff', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.84rem' }}
          >
            🔄 تحديث
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            style={{ padding: '0.48rem 0.9rem', borderRadius: '10px', border: 'none', background: '#475569', color: '#fff', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.84rem' }}
          >
            🖨️ طباعة
          </button>
          {typeof onClose === 'function' && (
            <button
              type="button"
              onClick={onClose}
              style={{ padding: '0.48rem 0.9rem', borderRadius: '10px', border: '1px solid #475569', background: 'transparent', color: '#e2e8f0', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.84rem' }}
            >
              ✕ إغلاق
            </button>
          )}
        </div>
      </div>

      {error && (
        <div style={{ background: 'rgba(239,68,68,0.15)', border: '1px solid #ef4444', color: '#fca5a5', padding: '0.85rem 1.25rem', borderRadius: '14px', marginBottom: '1rem', fontWeight: 'bold' }}>
          ⚠️ {error}
        </div>
      )}

      {loading ? (
        <div style={{ padding: '3rem', textAlign: 'center', color: '#94a3b8' }}>جاري تحميل كافة تفاصيل الراتب والحضور والسلف... ⏳</div>
      ) : details && s && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {/* Schedule Info Banner */}
          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', fontSize: '0.83rem', color: '#cbd5e1', background: 'rgba(15,23,42,0.55)', padding: '0.75rem 1.1rem', borderRadius: '12px', border: '1px solid #334155' }}>
            <span><strong>النظام:</strong> {emp.attendance_mode === 'checkin_checkout' ? 'حضور وانصراف' : 'حضور فقط'}</span>
            <span>|</span>
            <span><strong>موعد الحضور:</strong> {emp.work_start_time} (سماح {emp.grace_minutes} د)</span>
            {emp.attendance_mode === 'checkin_checkout' && (
              <>
                <span>|</span>
                <span><strong>موعد الانصراف:</strong> {emp.work_end_time}</span>
              </>
            )}
            <span>|</span>
            <span><strong>كود البصمة:</strong> {emp.zk_user_id || emp.code}</span>
          </div>

          {/* KPI Summary Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.85rem' }}>
            <div style={{ background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.35)', padding: '1rem', borderRadius: '14px' }}>
              <div style={{ fontSize: '0.78rem', color: '#86efac', fontWeight: 'bold' }}>صافي الراتب المستحق</div>
              <div style={{ fontSize: '1.45rem', fontWeight: 900, color: '#4ade80', marginTop: '0.25rem' }}>{fmt(s.net_salary)} ج.م</div>
            </div>

            <div style={{ background: 'rgba(56,189,248,0.1)', border: '1px solid rgba(56,189,248,0.3)', padding: '1rem', borderRadius: '14px' }}>
              <div style={{ fontSize: '0.78rem', color: '#7dd3fc', fontWeight: 'bold' }}>الأساسي + البدلات + العمولة</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#38bdf8', marginTop: '0.25rem' }}>
                +{fmt(s.basic_salary + s.allowances + s.commission_amount + s.overtime_amount + s.bonus_amount)} ج.م
              </div>
              <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                أساسي {fmt(s.basic_salary)} | بدلات {fmt(s.allowances)} | عمولة {fmt(s.commission_amount)}
              </div>
            </div>

            <div style={{ background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.3)', padding: '1rem', borderRadius: '14px' }}>
              <div style={{ fontSize: '0.78rem', color: '#fcd34d', fontWeight: 'bold' }}>التأخير والانصراف المبكر</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#fbbf24', marginTop: '0.25rem' }}>-{fmt(s.late_deduction)} ج.م</div>
              <div style={{ fontSize: '0.72rem', color: '#cbd5e1', marginTop: '0.2rem' }}>
                {s.total_delay_minutes} د (تأخير {s.late_only_minutes} + مبكر {s.early_leave_minutes})
              </div>
            </div>

            <div style={{ background: 'rgba(244,63,94,0.12)', border: '1px solid rgba(244,63,94,0.35)', padding: '1rem', borderRadius: '14px' }}>
              <div style={{ fontSize: '0.78rem', color: '#fda4af', fontWeight: 'bold' }}>خصم اللائحة والغياب</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#fb7185', marginTop: '0.25rem' }}>
                -{fmt(s.policy_deduction + s.absence_deduction)} ج.م
              </div>
              <div style={{ fontSize: '0.72rem', color: '#fecdd3', marginTop: '0.2rem' }}>
                لائحة: {s.policy_days} ي ({fmt(s.policy_deduction)}) | غياب: {s.absence_days} ي ({fmt(s.absence_deduction)})
              </div>
            </div>

            <div style={{ background: 'rgba(234,179,8,0.1)', border: '1px solid rgba(234,179,8,0.3)', padding: '1rem', borderRadius: '14px' }}>
              <div style={{ fontSize: '0.78rem', color: '#fde047', fontWeight: 'bold' }}>السُّلف والأقساط</div>
              <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#facc15', marginTop: '0.25rem' }}>
                -{fmt(s.loan_deduction)} ج.م
              </div>
              <div style={{ fontSize: '0.72rem', color: '#cbd5e1', marginTop: '0.2rem' }}>
                قسط الشهر | المتبقي الكلي: {fmt(s.total_loans_remaining)} ج.م
              </div>
            </div>
          </div>

          {/* 1. Policy Days Section ("لائحة") */}
          <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.1rem', borderRadius: '16px', border: details.policyDays.length > 0 ? '1px solid rgba(244,63,94,0.45)' : '1px solid #334155' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h4 style={{ margin: 0, color: details.policyDays.length > 0 ? '#fda4af' : '#4ade80' }}>
                🚨 أيام اللائحة — غياب بدون طلب إجازة ({details.policyDays.length} يوم)
              </h4>
              <span style={{ fontSize: '0.8rem', color: '#94a3b8' }}>قيمة يوم اللائحة: {fmt(s.policy_day_rate)} ج.م</span>
            </div>
            {details.policyDays.length === 0 ? (
              <div style={{ fontSize: '0.86rem', color: '#4ade80' }}>✅ لا توجد أيام لائحة في هذا الشهر.</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem', textAlign: 'right' }}>
                  <thead>
                    <tr style={{ background: '#1e293b', color: '#cbd5e1' }}>
                      <th style={{ padding: '0.6rem', textAlign: 'center' }}>التاريخ</th>
                      <th style={{ padding: '0.6rem', textAlign: 'center' }}>حالة الطلب</th>
                      <th style={{ padding: '0.6rem', textAlign: 'center' }}>الخصم المطبق</th>
                      {typeof onRequestLeave === 'function' && <th style={{ padding: '0.6rem', textAlign: 'center' }}>إجراء</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {details.policyDays.map((p, i) => (
                      <tr key={i} style={{ borderBottom: '1px solid #334155' }}>
                        <td style={{ padding: '0.55rem', textAlign: 'center', fontWeight: 'bold', color: '#fca5a5' }}>{p.date}</td>
                        <td style={{ padding: '0.55rem', textAlign: 'center' }}>
                          {p.leave_status === 'pending' ? '⏳ طلب إجازة بانتظار موافقة المدير' : p.leave_status === 'rejected' ? '🚨 لائحة (مرفوض الطلب)' : '🚨 نازل عليه لائحة — لم يقدم طلب'}
                        </td>
                        <td style={{ padding: '0.55rem', textAlign: 'center', color: '#fb7185', fontWeight: 'bold' }}>-{fmt(s.policy_day_rate)} ج.م</td>
                        {typeof onRequestLeave === 'function' && (
                          <td style={{ padding: '0.55rem', textAlign: 'center' }}>
                            {p.leave_status !== 'pending' && (
                              <button
                                type="button"
                                onClick={() => onRequestLeave(p.date)}
                                style={{ padding: '0.3rem 0.7rem', borderRadius: '8px', border: 'none', background: '#2563eb', color: '#fff', fontSize: '0.76rem', fontWeight: 'bold', cursor: 'pointer' }}
                              >
                                📝 تقديم طلب إجازة
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 2. Daily Attendance, Lateness & Early Leave Breakdown */}
          <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.1rem', borderRadius: '16px', border: '1px solid #334155' }}>
            <h4 style={{ margin: '0 0 0.75rem 0', color: '#38bdf8' }}>
              🕒 سجل الحضور والتأخيرات والإضافي يوم بيوم ({details.attendanceLogs.length} حركة)
            </h4>
            {details.attendanceLogs.length === 0 ? (
              <div style={{ fontSize: '0.86rem', color: '#94a3b8' }}>لا توجد سجلات بصمة مسجلة في هذا الشهر.</div>
            ) : (
              <div style={{ overflowX: 'auto', maxHeight: '300px', overflowY: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.83rem', textAlign: 'center' }}>
                  <thead>
                    <tr style={{ background: '#1e293b', color: '#cbd5e1', position: 'sticky', top: 0 }}>
                      <th style={{ padding: '0.6rem' }}>التاريخ</th>
                      <th style={{ padding: '0.6rem' }}>المكان / البصمة</th>
                      <th style={{ padding: '0.6rem' }}>الحضور</th>
                      <th style={{ padding: '0.6rem' }}>الانصراف</th>
                      <th style={{ padding: '0.6rem' }}>تأخير</th>
                      <th style={{ padding: '0.6rem' }}>انصراف مبكر</th>
                      <th style={{ padding: '0.6rem' }}>إضافي</th>
                      <th style={{ padding: '0.6rem' }}>الحالة</th>
                      <th style={{ padding: '0.6rem' }}>ملاحظات</th>
                    </tr>
                  </thead>
                  <tbody>
                    {details.attendanceLogs.map(log => (
                      <tr key={log.id} style={{ borderBottom: '1px solid #334155' }}>
                        <td style={{ padding: '0.55rem', fontWeight: 'bold' }}>{log.date}</td>
                        <td style={{ padding: '0.55rem', color: '#38bdf8', fontWeight: 'bold' }}>
                          {log.work_zone_name || log.device_name || '—'}
                        </td>
                        <td style={{ padding: '0.55rem', color: '#38bdf8' }}>
                          {log.check_in ? new Date(log.check_in).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) : '—'}
                        </td>
                        <td style={{ padding: '0.55rem', color: '#4ade80' }}>
                          {log.check_out ? new Date(log.check_out).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }) : '—'}
                        </td>
                        <td style={{ padding: '0.55rem', color: log.late_minutes > 0 ? '#f87171' : '#94a3b8', fontWeight: log.late_minutes > 0 ? 'bold' : 'normal' }}>
                          {log.late_minutes > 0 ? `${log.late_minutes} د` : '0'}
                        </td>
                        <td style={{ padding: '0.55rem', color: log.early_leave_minutes > 0 ? '#fbbf24' : '#94a3b8', fontWeight: log.early_leave_minutes > 0 ? 'bold' : 'normal' }}>
                          {log.early_leave_minutes > 0 ? `${log.early_leave_minutes} د` : '0'}
                        </td>
                        <td style={{ padding: '0.55rem', color: log.overtime_minutes > 0 ? '#38bdf8' : '#94a3b8' }}>
                          {log.overtime_minutes > 0 ? `+${log.overtime_minutes} د` : '0'}
                        </td>
                        <td style={{ padding: '0.55rem' }}>
                          {log.status === 'present' ? '🟢 حاضر' : log.status === 'excused' ? '🏖️ إجازة' : log.status === 'absent' ? '🔴 غياب' : '🟠 متأخر'}
                        </td>
                        <td style={{ padding: '0.55rem', color: '#94a3b8' }}>{log.notes || log.device_name || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 3. Loans & Installments + Treasury Advances */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
            <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.1rem', borderRadius: '16px', border: '1px solid #334155' }}>
              <h4 style={{ margin: '0 0 0.75rem 0', color: '#facc15' }}>
                💳 السُّلف والقروض المجدولة ({details.loans.length})
              </h4>
              {details.loans.length === 0 && details.monthInstallments.length === 0 ? (
                <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>لا توجد قروض أو أقساط مجدولة على الموظف.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem', fontSize: '0.83rem' }}>
                  {details.loans.map(ln => (
                    <div key={ln.id} style={{ padding: '0.7rem', background: 'rgba(255,255,255,0.03)', borderRadius: '10px', border: '1px solid #334155' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold' }}>
                        <span>{ln.title}</span>
                        <span style={{ color: '#facc15' }}>الإجمالي: {fmt(ln.total_amount)} ج.م</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94a3b8', marginTop: '0.25rem', fontSize: '0.78rem' }}>
                        <span>المسدد: {fmt(ln.total_paid_amount)} ج.م ({ln.paid_installments}/{ln.total_installments} قسط)</span>
                        <span style={{ color: Number(ln.remaining_amount) > 0 ? '#fca5a5' : '#4ade80' }}>
                          المتبقي: {fmt(ln.remaining_amount)} ج.م
                        </span>
                      </div>
                    </div>
                  ))}
                  {details.monthInstallments.length > 0 && (
                    <div style={{ marginTop: '0.3rem', fontSize: '0.8rem', color: '#fde047' }}>
                      <strong>أقساط الشهر ({details.monthInstallments.length}):</strong>{' '}
                      {details.monthInstallments.map(i => `${i.due_date?.slice(0, 10)}: ${fmt(i.amount)} ج.م (${i.status === 'paid' ? 'مدفوع' : 'معلق'})`).join(' | ')}
                    </div>
                  )}
                </div>
              )}

              {details.safeLoans.length > 0 && (
                <div style={{ marginTop: '0.85rem', borderTop: '1px dashed #334155', paddingTop: '0.75rem' }}>
                  <div style={{ fontWeight: 'bold', fontSize: '0.82rem', color: '#fb923c', marginBottom: '0.4rem' }}>
                    💸 سُلف مسحوبة من الخزينة / البنك ({details.safeLoans.length}):
                  </div>
                  {details.safeLoans.slice(0, 6).map(t => (
                    <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', padding: '0.25rem 0', color: '#cbd5e1' }}>
                      <span>{new Date(t.date).toLocaleDateString('ar-EG')} — {t.notes || 'سلفة'}</span>
                      <strong style={{ color: '#fb923c' }}>{fmt(t.amount)} ج.م</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 4. Leave Requests in Month */}
            <div style={{ background: 'var(--bg-primary, #0f172a)', padding: '1.1rem', borderRadius: '16px', border: '1px solid #334155' }}>
              <h4 style={{ margin: '0 0 0.75rem 0', color: '#2dd4bf' }}>
                🏖️ طلبات الإجازات في الشهر ({details.leaves.length})
              </h4>
              {details.leaves.length === 0 ? (
                <div style={{ fontSize: '0.85rem', color: '#94a3b8' }}>لا توجد طلبات إجازة في هذا الشهر.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem', fontSize: '0.82rem' }}>
                  {details.leaves.map(lv => (
                    <div key={lv.id} style={{ padding: '0.65rem', background: 'rgba(255,255,255,0.03)', borderRadius: '10px', border: '1px solid #334155' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold' }}>
                        <span>
                          {LEAVE_LABELS[lv.leave_type] || lv.leave_type}{' '}
                          {(lv.leave_type === 'half_day_late' || lv.leave_type === 'half_day_early')
                            ? `(${lv.permission_minutes || 240} د)`
                            : `(${lv.days_count} يوم)`}
                        </span>
                        <span style={{ color: lv.status === 'approved' ? '#4ade80' : lv.status === 'rejected' ? '#f87171' : '#fbbf24' }}>
                          {lv.status === 'approved' ? '✅ معتمدة' : lv.status === 'rejected' ? '❌ مرفوضة' : '⏳ معلق'}
                        </span>
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '0.76rem', marginTop: '0.2rem' }}>
                        من {lv.start_date} إلى {lv.end_date} • {lv.is_paid ? 'بأجر (لا تخصم)' : 'بدون أجر (تُخصم)'}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
