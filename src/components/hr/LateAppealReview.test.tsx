// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LateAppealReview, { LateOutcomeSelect } from './LateAppealReview'
import { decideLateAppeal } from '../../lib/lateAccumulationApi'

vi.mock('../../lib/lateAccumulationApi', () => ({ decideLateAppeal: vi.fn() }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const candidate = {
  id: 'appeal', employee_code: 'E1', employee_name: 'ทดสอบ', event_date: '2026-11-02',
  reason: 'ลืมสแกน', decision_note: 'ตรวจกล้องแล้ว', existing_exemption: null, cases: ['CASE-1'],
}

describe('late appeal review', () => {
  it('requires an explicit choice for a new appeal', () => {
    const onChange = vi.fn()
    render(<LateOutcomeSelect onChange={onChange} />)
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select.value).toBe('')
    fireEvent.change(select, { target: { value: 'points_only' } })
    expect(onChange).toHaveBeenCalledWith('points_only')
  })
  it('shows linked cases, requires a reason and saves once after confirmation', async () => {
    const saved = vi.fn()
    render(<LateAppealReview candidates={[candidate]} onSaved={saved} />)
    fireEvent.click(screen.getByText('พิจารณา'))
    const submit = screen.getByText('ยืนยันผลโดยไม่คืนคะแนนซ้ำ') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    expect(screen.getAllByText(/CASE-1/)).toHaveLength(2)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'exempt' } })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  ' } })
    expect(submit.disabled).toBe(true)
    expect(decideLateAppeal).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'มาตรงเวลา' } })
    fireEvent.click(submit)
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
    expect(decideLateAppeal).toHaveBeenCalledTimes(1)
    expect(decideLateAppeal).toHaveBeenCalledWith('appeal', 'exempt', 'มาตรงเวลา', true)
  })
  it('keeps a stale decision visible as an inline error', async () => {
    vi.mocked(decideLateAppeal).mockRejectedValueOnce(new Error('พิจารณาแล้ว'))
    const saved = vi.fn()
    render(<LateAppealReview candidates={[candidate]} onSaved={saved} />)
    fireEvent.click(screen.getByText('พิจารณา'))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'points_only' } })
    fireEvent.click(screen.getByText('ยืนยันผลโดยไม่คืนคะแนนซ้ำ'))
    expect((await screen.findByRole('alert')).textContent).toBe('พิจารณาแล้ว')
    expect(saved).not.toHaveBeenCalled()
  })
})
