import { useSearchParams } from 'react-router-dom'
import SalesReports from './SalesReports'
import ClaimReports from './ClaimReports'

export default function Reports() {
  const [params, setParams] = useSearchParams()
  const claims = params.get('tab') === 'claims'
  const tabClass = (active: boolean) => `border-b-2 px-4 py-3 text-sm font-semibold ${active
    ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-600 hover:text-blue-700'}`

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <nav aria-label="ประเภทรายงาน" className="shrink-0 border-b border-gray-200">
        <button type="button" aria-pressed={!claims} className={tabClass(!claims)}
          onClick={() => setParams({})}>ยอดขาย</button>
        <button type="button" aria-pressed={claims} className={tabClass(claims)}
          onClick={() => { if (!claims) setParams({ tab: 'claims' }) }}>เคลม</button>
      </nav>
      <div className={`min-h-0 flex-1 ${claims ? 'overflow-y-auto' : ''}`}>
        {claims ? <ClaimReports key={params.toString()} initialFrom={params.get('from')} initialTo={params.get('to')} /> : <SalesReports />}
      </div>
    </div>
  )
}
