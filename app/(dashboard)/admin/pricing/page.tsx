import Link from 'next/link'
import { AdminPageCard } from '@/components/admin/AdminUi'
import { requireAdminPageUser } from '@/lib/server/admin-queries'
import { loadPricingRulesForAdmin, pricePlanNgn } from '@/lib/server/data-pricing'
import { getPricedAmigoPlans } from '@/lib/server/amigo-bills'
import { getPricedAsbdataPlans, listAsbdataPlanTypes } from '@/lib/server/asbdata-bills'
import { getPricedBardetechPlans, listBardetechPlanTypes } from '@/lib/server/bardetech-bills'
import { getPricedAlrahuzdataPlans, listAlrahuzdataPlanTypes } from '@/lib/server/alrahuzdata-bills'
import { getPricedBilalsadasubPlans, listBilalsadasubPlanTypes } from '@/lib/server/bilalsadasub-bills'
import { getNetworkProviders } from '@/lib/server/data'
import { isFlutterwaveBillsEnabled, listFlutterwaveDataBundleNetworkProviders } from '@/lib/server/flutterwave-bills'
import { PricingClient, type PricingPlanOption } from './PricingClient'

export default async function AdminPricingPage() {
  await requireAdminPageUser()

  const [rules, amigoPlans, asbdataPlans, asbdataPlanTypes, bardetechPlans, bardetechPlanTypes, alrahuzdataPlans, alrahuzdataPlanTypes, bilalsadasubPlans, bilalsadasubPlanTypes, baseNetworkProviders] = await Promise.all([
    loadPricingRulesForAdmin(),
    getPricedAmigoPlans().catch(() => []),
    getPricedAsbdataPlans().catch(() => []),
    listAsbdataPlanTypes(),
    getPricedBardetechPlans().catch(() => []),
    listBardetechPlanTypes(),
    getPricedAlrahuzdataPlans().catch(() => []),
    listAlrahuzdataPlanTypes(),
    getPricedBilalsadasubPlans().catch(() => []),
    listBilalsadasubPlanTypes(),
    getNetworkProviders(),
  ])

  const flutterwaveNetworkProviders = isFlutterwaveBillsEnabled()
    ? await listFlutterwaveDataBundleNetworkProviders(baseNetworkProviders).catch(() => baseNetworkProviders)
    : []
  const flutterwavePlans = flutterwaveNetworkProviders.flatMap(network => (network.dataBundles ?? []).map(bundle => {
    const priced = pricePlanNgn(rules, {
      vendor: 'flutterwave',
      network: network.name,
      planType: 'STANDARD',
      variationCode: bundle.itemCode,
    }, bundle.amount)
    return {
      vendor: 'flutterwave' as const,
      network: network.name,
      planType: 'STANDARD',
      variationCode: bundle.itemCode,
      label: `${bundle.label}${bundle.validity ? ` · ${bundle.validity}` : ''}`,
      costNgn: priced.costNgn,
      retailNgn: priced.retailNgn,
      manualRetailNgn: priced.manualRetailNgn,
    }
  }))

  const preview = [
    ...amigoPlans.slice(0, 4).map(plan => ({
      vendor: 'amigo' as const,
      name: `${plan.network} ${plan.label}`,
      variationCode: String(plan.planId),
      costNgn: plan.costNgn,
      marginNgn: plan.marginNgn,
      retailNgn: plan.retailNgn,
      manualRetailNgn: plan.manualRetailNgn,
    })),
    ...asbdataPlans.slice(0, 4).map(plan => ({
      vendor: 'asbdata' as const,
      name: `${plan.network} ${plan.size}`,
      variationCode: String(plan.planId),
      costNgn: plan.costNgn,
      marginNgn: plan.marginNgn,
      retailNgn: plan.retailNgn,
      manualRetailNgn: plan.manualRetailNgn,
    })),
    ...bardetechPlans.slice(0, 4).map(plan => ({
      vendor: 'bardetech' as const,
      name: `${plan.network} ${plan.size}`,
      variationCode: String(plan.planId),
      costNgn: plan.costNgn,
      marginNgn: plan.marginNgn,
      retailNgn: plan.retailNgn,
      manualRetailNgn: plan.manualRetailNgn,
    })),
    ...alrahuzdataPlans.slice(0, 4).map(plan => ({
      vendor: 'alrahuzdata' as const,
      name: `${plan.network} ${plan.size}`,
      variationCode: String(plan.planId), costNgn: plan.costNgn, marginNgn: plan.marginNgn,
      retailNgn: plan.retailNgn, manualRetailNgn: plan.manualRetailNgn,
    })),
    ...bilalsadasubPlans.slice(0, 4).map(plan => ({
      vendor: 'bilalsadasub' as const, name: `${plan.network} ${plan.size}`, variationCode: String(plan.planId),
      costNgn: plan.costNgn, marginNgn: plan.marginNgn, retailNgn: plan.retailNgn, manualRetailNgn: plan.manualRetailNgn,
    })),
  ]

  const plans: PricingPlanOption[] = [
    ...amigoPlans.map(plan => ({
      vendor: 'amigo' as const,
      network: plan.network,
      planType: plan.planType,
      variationCode: String(plan.planId),
      label: `${plan.label}${plan.validity ? ` · ${plan.validity}` : ''}`,
      costNgn: plan.costNgn,
      retailNgn: plan.retailNgn,
      manualRetailNgn: plan.manualRetailNgn,
    })),
    ...asbdataPlans.map(plan => ({
      vendor: 'asbdata' as const,
      network: plan.network,
      planType: plan.planTypeNormalized,
      variationCode: String(plan.planId),
      label: `${plan.size}${plan.validity ? ` · ${plan.validity}` : ''}`,
      costNgn: plan.costNgn,
      retailNgn: plan.retailNgn,
      manualRetailNgn: plan.manualRetailNgn,
    })),
    ...bardetechPlans.map(plan => ({
      vendor: 'bardetech' as const,
      network: plan.network,
      planType: plan.planTypeNormalized,
      variationCode: String(plan.planId),
      label: `${plan.size}${plan.validity ? ` · ${plan.validity}` : ''}`,
      costNgn: plan.costNgn,
      retailNgn: plan.retailNgn,
      manualRetailNgn: plan.manualRetailNgn,
    })),
    ...alrahuzdataPlans.map(plan => ({
      vendor: 'alrahuzdata' as const, network: plan.network, planType: plan.planTypeNormalized,
      variationCode: String(plan.planId), label: `${plan.size}${plan.validity ? ` · ${plan.validity}` : ''}`,
      costNgn: plan.costNgn, retailNgn: plan.retailNgn, manualRetailNgn: plan.manualRetailNgn,
    })),
    ...bilalsadasubPlans.map(plan => ({
      vendor: 'bilalsadasub' as const, network: plan.network, planType: plan.planTypeNormalized,
      variationCode: String(plan.planId), label: `${plan.size}${plan.validity ? ` · ${plan.validity}` : ''}`,
      costNgn: plan.costNgn, retailNgn: plan.retailNgn, manualRetailNgn: plan.manualRetailNgn,
    })),
    ...flutterwavePlans,
  ]

  const planTypes = Array.from(new Set([
    'STANDARD',
    'SME',
    'SME2',
    'GIFTING',
    'CORPORATE GIFTING',
    'AWOOF DATA',
    ...asbdataPlanTypes,
    ...bardetechPlanTypes,
    ...alrahuzdataPlanTypes,
    ...bilalsadasubPlanTypes,
    ...amigoPlans.map(plan => plan.planType),
  ])).sort()

  return (
    <div className="space-y-4">
      <AdminPageCard
        title="Data pricing"
        actions={(
          <Link
            href="/admin/pricing/disabled-plans"
            className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50"
          >
            Manage disabled plans
          </Link>
        )}
        description="Set an exact customer price for individual plans, or use profit rules to price plans automatically from provider cost."
      >
        <PricingClient
          initialRules={rules}
          preview={preview}
          plans={plans}
          networks={['MTN', 'Airtel', 'Glo', '9mobile']}
          planTypes={planTypes}
        />
      </AdminPageCard>

      <AdminPageCard
        title="Price basics"
        description="A quick guide to provider cost, MafitaPay profit, and customer price."
      >
        <div className="space-y-3 p-4 text-sm leading-relaxed text-slate-500">
          <p>
            The provider cost is what MafitaPay pays to deliver the plan. The customer price is the provider cost plus MafitaPay profit.
          </p>
          <p>
            The all-provider default applies unless a provider-specific, network, plan category, or individual-plan rule overrides it.
          </p>
          <p>
            The example above uses a ₦1,000 provider cost. The plan preview below Advanced pricing rules shows current provider costs and customer prices.
          </p>
          <p>
            Bank transfer fees are managed under{' '}
            <a href="/admin/margins" className="font-semibold text-[#8c6b31] hover:underline">
              Profit margins
            </a>
            . Crypto prices are managed under{' '}
            <a href="/admin/catalogs/assets" className="font-semibold text-[#8c6b31] hover:underline">
              Crypto assets
            </a>
            .
          </p>
          <p>
            To hide a plan without deleting it, open{' '}
            <a href="/admin/pricing/disabled-plans" className="font-semibold text-[#8c6b31] hover:underline">
              Disabled data plans
            </a>
            .
          </p>
        </div>
      </AdminPageCard>
    </div>
  )
}
