import { describe, expect, it, vi } from 'vitest'
import type { HRCompany } from '../types'
import type { PayrollItem, PayrollRun } from './payrollApi'
import { buildScheduledPayroll, findOverlappingPayrollDrafts, payrollDraftChanges, payrollFinancialYtd, setPeriodManualAmount } from './payrollPaymentApi'
import { DEFAULT_PAY_SCHEDULE_ID, type PaySchedule } from './payrollSchedule'

vi.mock('./supabase', () => ({
  supabase: {
    from: () => ({ select: () => ({ eq: async () => ({
      data: [{ id: 'employee-1', employee_code: 'EMP00003', first_name: 'First', last_name: 'Last',
        employment_status: 'active', contract_type: 'permanent', monthly_personal_tax: 0, monthly_student_loan: 0 }],
      error: null,
    }) }) }),
  },
}))
const { fetchPages } = vi.hoisted(() => ({ fetchPages: vi.fn().mockResolvedValue([]) }))
vi.mock('./supabasePagination', () => ({ fetchAllSupabasePages: fetchPages }))
vi.mock('./payrollApi', async importOriginal => ({
  ...await importOriginal<typeof import('./payrollApi')>(),
  fetchPayrollRun: async () => null,
  fetchSocialSecuritySettings: async () => ({}),
  isEmployeeSocialSecurityEnabled: () => true,
  calculateEmployeeSocialSecurity: () => 875,
  fetchMonthlyWageSummaries: async () => ({
    'employee-1': { calendarDays: 30, payableDays: 30, monthlyRate: 56500, details: [{
      startDate: '2026-11-01', endDate: '2026-11-30', calendarDays: 30, payableDays: 30,
      monthlyRate: 56500, positionAllowance: 0, amount: 56500, allowanceAmount: 0,
    }] },
  }),
  fetchDailyWageSummaries: async () => ({}),
  fetchPayrollLeaveDeductions: async () => ({}),
  fetchPayrollOvertime: async () => ({}),
}))

const company = { id: 'company-1', ewf_enabled: false } as HRCompany
const schedule = { id: DEFAULT_PAY_SCHEDULE_ID, deduction_policy: 'last' } as PaySchedule
const period = { start: '2026-11-01', end: '2026-11-30', paymentDate: '2026-11-30' }
const reviewedAt = '2026-11-30T10:00:00.000Z'

async function reviewedDraft() {
  const [initial] = (await buildScheduledPayroll(company, 'permanent', schedule, period, null)).items
  const edited = setPeriodManualAmount(setPeriodManualAmount(initial, 'personal_tax', 2000), 'student_loan', 239)
  return { ...edited, id: 'item-1', reviewed_at: reviewedAt, reviewed_by: 'reviewer-1' }
}

describe('monthly payroll shared across views', () => {
  it('keeps saved tax, student loan and review status when reopening an older monthly draft', async () => {
    const item = await reviewedDraft()
    const old = { ...item, earning_dates: null, deduction_allocations: null } satisfies PayrollItem
    const draft = { id: 'run-1', status: 'draft', items: [old] } as PayrollRun
    const [rebuilt] = (await buildScheduledPayroll(company, 'permanent', schedule, period, draft)).items

    expect(rebuilt).toMatchObject({ personal_tax: 2000, student_loan: 239, reviewed_at: reviewedAt,
      deduction_allocations: { '2026-11': { personal_tax: 2000, student_loan: 239 } } })
    expect(payrollDraftChanges([old], [rebuilt])).toEqual([])
  })

  it('keeps the review across equivalent date formats and clears it when a real amount differs', async () => {
    const item = await reviewedDraft()
    const detail = item.monthly_wage_details![0]
    const old = { ...item, earning_dates: null, social_security: 750,
      monthly_wage_details: item.earning_dates!.map(date => ({ ...detail, startDate: date, endDate: date })) }
    const draft = { id: 'run-1', status: 'draft', items: [old] } as PayrollRun
    const [rebuilt] = (await buildScheduledPayroll(company, 'permanent', schedule, period, draft)).items

    expect(rebuilt.reviewed_at).toBeNull()
    expect(payrollDraftChanges([old], [rebuilt])).toEqual(['EMP00003 สปส. 750 → 875'])
  })
})


describe('scheduled slip cumulative income', () => {
  const current = { employee_id: 'employee-1', base_salary: 8500 } as PayrollItem
  const historical = { id: 'previous-slip', employee_id: current.employee_id, base_salary: 7933.33,
    run: { payroll_month: '2026-11-01' } }

  it('includes a confirmed earlier slip without an allocation', async () => {
    fetchPages.mockResolvedValueOnce([]).mockResolvedValueOnce([historical])
    expect((await payrollFinancialYtd(company.id, current, '2026-11', true)).income).toBeCloseTo(16433.33)
  })

  it('does not count the saved slip twice when its allocation already exists', async () => {
    fetchPages.mockResolvedValueOnce([
      { payroll_item_id: historical.id, earning_month: '2026-11-01',
        allocation_key: 'previous-slip:2026-11-01', amounts: { base_salary: 7933.33 } },
    ]).mockResolvedValueOnce([historical])
    expect((await payrollFinancialYtd(company.id, current, '2026-11', true)).income).toBeCloseTo(16433.33)
  })
})

describe('overlapping payroll drafts', () => {
  const firstHalf = { start: '2026-11-01', end: '2026-11-15', paymentDate: '2026-11-15' }
  const current = { employee_id: 'employee-24', earning_dates: ['2026-11-02', '2026-11-03', '2026-11-05'] } as PayrollItem
  const previous = { employee_id: current.employee_id, employee_code: 'EMP00024', base_salary: 10200 } as PayrollItem
  const draft = { id: 'old-draft', company_id: company.id, payroll_month: '2026-11-01', payroll_type: 'monthly_uninsured',
    status: 'draft', items: [previous] } as PayrollRun

  it('finds a legacy full-month draft and reports only the shared days', () => {
    expect(findOverlappingPayrollDrafts([draft], company.id, 'monthly_uninsured', 'twice-monthly', firstHalf, undefined, [current]))
      .toEqual([{ draft, start: '2026-11-01', end: '2026-11-30', overlaps: [{ item: previous, ranges: [
        { start: '2026-11-02', end: '2026-11-03' }, { start: '2026-11-05', end: '2026-11-05' },
      ] }] }])
  })

  it('ignores the current draft, another company, cancelled records and disjoint dates', () => {
    const history: PayrollRun[] = [{ ...draft, id: 'current' }, { ...draft, company_id: 'other' },
      { ...draft, status: 'cancelled' }, { ...draft, items: [{ ...previous, earning_dates: ['2026-11-16'] }] }]
    expect(findOverlappingPayrollDrafts(history, company.id, 'monthly_uninsured', 'twice-monthly', firstHalf, 'current', [current])).toEqual([])
  })
})
