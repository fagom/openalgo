import {
  ArrowDown,
  ArrowUp,
  ClipboardList,
  Download,
  FilterX,
  Loader2,
  Pencil,
  RefreshCw,
  Settings2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { type QuotesData, tradingApi } from '@/api/trading'
import { CategorySection } from '@/components/trading/CategorySection'
import { ChartSymbolLink } from '@/components/trading/ChartSymbolLink'
import GttTab from '@/components/trading/GttTab'
import { StatusDot, type StatusDotColor } from '@/components/trading/StatusDot'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { type OrderEventType, useOrderEventRefresh } from '@/hooks/useOrderEventRefresh'
// Note: AlertDialog still used for Cancel All Orders
import { useSupportedExchanges } from '@/hooks/useSupportedExchanges'
import { groupByInstrumentCategory, sortCategoryKeys } from '@/lib/instrumentCategory'
import { cn, makeFormatCurrency, sanitizeCSV } from '@/lib/utils'
import { useAuthStore } from '@/stores/authStore'
import { onModeChange } from '@/stores/themeStore'
import type { Order, OrderStats } from '@/types/trading'
import { showToast } from '@/utils/toast'

// Sort configuration types
type SortKey = 'timestamp' | 'symbol' | 'action' | 'order_status' | 'price'
interface SortConfig {
  key: SortKey
  direction: 'asc' | 'desc'
}

// Fixed: Defined outside component to prevent effect dependency churn and repeated socket re-subscriptions
const ORDER_BOOK_EVENTS: OrderEventType[] = [
  'order_event',
  'analyzer_update',
  'cancel_order_event',
  'modify_order_event',
]

/**
 * Helper to convert various broker timestamp formats into a sortable number.
 * Ensures chronological accuracy for non-ISO formats.
 */
function parseTimestamp(timestamp: string): number {
  if (!timestamp) return 0

  let date = new Date(timestamp)

  // If invalid, try "HH:MM:SS DD-MM-YYYY" (Flattrade/Shoonya/Zebu/Firstock norentm format)
  if (Number.isNaN(date.getTime())) {
    const norentm = timestamp.match(/^(\d{2}:\d{2}:\d{2})\s+(\d{2})-(\d{2})-(\d{4})$/)
    if (norentm) {
      date = new Date(`${norentm[4]}-${norentm[3]}-${norentm[2]}T${norentm[1]}`)
    }
  }

  // If invalid, try "DD-MM-YYYY HH:MM:SS"
  if (Number.isNaN(date.getTime())) {
    const ddmmyyyy = timestamp.match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}:\d{2}:\d{2})$/)
    if (ddmmyyyy) {
      date = new Date(`${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}T${ddmmyyyy[4]}`)
    }
  }

  return date.getTime() || 0
}

function formatTime(timestamp: string): string {
  if (!timestamp) return '-'

  const timeValue = parseTimestamp(timestamp)
  if (timeValue === 0) {
    // Last resort: extract HH:MM:SS if embedded in the string
    const timeMatch = timestamp.match(/(\d{2}:\d{2}:\d{2})/)
    return timeMatch ? timeMatch[1] : timestamp
  }

  const date = new Date(timeValue)
  return date.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

const statusConfig: Record<string, { color: StatusDotColor; label: string }> = {
  complete: { color: 'success', label: 'complete' },
  rejected: { color: 'destructive', label: 'rejected' },
  cancelled: { color: 'muted', label: 'cancelled' },
  open: { color: 'primary', label: 'open' },
  'trigger pending': { color: 'warning', label: 'trigger pending' },
}

/** One spelling per status: some brokers write "trigger_pending". */
function normaliseOrderStatus(status: unknown): string {
  return String(status ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
}

/**
 * Orders still working at the exchange, which can be modified or cancelled.
 * An SL or SL-M order waits in "trigger pending" until its trigger price is
 * touched; it is as much a working order as an "open" one.
 */
function isWorkingOrder(status: unknown): boolean {
  const s = normaliseOrderStatus(status)
  return s === 'open' || s === 'trigger pending'
}

function formatDateLabel(timestamp: string): string {
  const timeValue = parseTimestamp(timestamp)
  if (timeValue === 0) return 'Undated'
  return new Date(timeValue).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  })
}

/**
 * Consecutive rows sharing a date are grouped under one heading -- Groww's
 * order-list layout. Groups by adjacency rather than re-sorting, so whatever
 * sort the trader picked (by symbol, price, status, ...) is respected; equal
 * dates that land next to each other still get one heading.
 */
function groupByDate<T extends { timestamp: string }>(items: T[]): { label: string; items: T[] }[] {
  const groups: { label: string; items: T[] }[] = []
  for (const item of items) {
    const label = formatDateLabel(item.timestamp)
    const last = groups[groups.length - 1]
    if (last && last.label === label) {
      last.items.push(item)
    } else {
      groups.push({ label, items: [item] })
    }
  }
  return groups
}

export default function OrderBook() {
  const { apiKey, user } = useAuthStore()
  const { isCrypto } = useSupportedExchanges()
  const formatCurrency = useMemo(() => makeFormatCurrency(user?.broker), [user?.broker])
  const [orders, setOrders] = useState<Order[]>([])
  const [stats, setStats] = useState<OrderStats | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Filter state
  const [statusFilter, setStatusFilter] = useState<string[]>([])
  const [settingsOpen, setSettingsOpen] = useState(false)

  // Sort state - Default: most recent first
  const [sortConfig, setSortConfig] = useState<SortConfig>({
    key: 'timestamp',
    direction: 'desc',
  })

  // Modify order state
  const [modifyDialogOpen, setModifyDialogOpen] = useState(false)
  const [modifyingOrder, setModifyingOrder] = useState<Order | null>(null)
  const [quotes, setQuotes] = useState<QuotesData | null>(null)
  const [isLoadingQuotes, setIsLoadingQuotes] = useState(false)
  const [modifyForm, setModifyForm] = useState({
    quantity: 0,
    price: 0,
    trigger_price: 0,
    pricetype: 'MARKET' as string,
    product: 'MIS' as string,
  })

  // Filter and Sort orders
  const sortedAndFilteredOrders = useMemo(() => {
    // 1. Filter Logic
    const filtered =
      statusFilter.length === 0
        ? orders
        : orders.filter((order) => statusFilter.includes(normaliseOrderStatus(order.order_status)))

    // 2. Sort Logic
    return [...filtered].sort((a, b) => {
      const aValue = a[sortConfig.key]
      const bValue = b[sortConfig.key]

      if (sortConfig.key === 'timestamp') {
        const aTime = parseTimestamp(aValue as string)
        const bTime = parseTimestamp(bValue as string)
        return sortConfig.direction === 'asc' ? aTime - bTime : bTime - aTime
      }

      // Numeric comparison for Price (broker payloads may carry it as string)
      if (sortConfig.key === 'price') {
        const aPrice = Number(aValue) || 0
        const bPrice = Number(bValue) || 0
        return sortConfig.direction === 'asc' ? aPrice - bPrice : bPrice - aPrice
      }

      // Standard string comparison for Symbol, Action, and Status
      if (aValue < bValue) return sortConfig.direction === 'asc' ? -1 : 1
      if (aValue > bValue) return sortConfig.direction === 'asc' ? 1 : -1

      // Symbol sort groups orders by instrument; order each group by price
      // so the book reads as a ladder per instrument (issue #1339 part 2).
      if (sortConfig.key === 'symbol') {
        return (Number(a.price) || 0) - (Number(b.price) || 0)
      }
      return 0
    })
  }, [orders, statusFilter, sortConfig])

  const ordersByCategory = useMemo(
    () =>
      groupByInstrumentCategory(
        sortedAndFilteredOrders,
        (o) => o.exchange,
        (o) => o.product
      ),
    [sortedAndFilteredOrders]
  )
  const categoryKeys = useMemo(
    () => sortCategoryKeys(Object.keys(ordersByCategory)),
    [ordersByCategory]
  )

  const requestSort = (key: SortKey) => {
    setSortConfig((prev) => ({
      key,
      direction: prev.key === key && prev.direction === 'asc' ? 'desc' : 'asc',
    }))
  }

  const hasActiveFilters = statusFilter.length > 0

  const toggleStatusFilter = (status: string) => {
    setStatusFilter((prev) => {
      if (prev.includes(status)) {
        return prev.filter((s) => s !== status)
      }
      return [...prev, status]
    })
  }

  const clearFilters = () => {
    setStatusFilter([])
  }

  const fetchOrders = useCallback(
    async (showRefresh = false) => {
      if (!apiKey) {
        setIsLoading(false)
        return
      }

      if (showRefresh) setIsRefreshing(true)

      try {
        const response = await tradingApi.getOrders(apiKey)
        if (response.status === 'success' && response.data) {
          setOrders(response.data.orders || [])
          setStats(response.data.statistics)
          setError(null)
        } else {
          setError(response.message || 'Failed to fetch orders')
        }
      } catch {
        setError('Failed to fetch orders')
      } finally {
        setIsLoading(false)
        setIsRefreshing(false)
      }
    },
    [apiKey]
  )

  useEffect(() => {
    fetchOrders()
  }, [fetchOrders])

  // Refresh on order events instead of polling
  useOrderEventRefresh(fetchOrders, {
    events: ORDER_BOOK_EVENTS,
  })

  // Listen for mode changes (live/analyze) and refresh data
  useEffect(() => {
    const unsubscribe = onModeChange(() => {
      fetchOrders()
    })
    return () => unsubscribe()
  }, [fetchOrders])

  const handleCancelOrder = async (orderid: string) => {
    try {
      const response = await tradingApi.cancelOrder(orderid)
      if (response.status === 'success') {
        showToast.success(`Order cancelled: ${orderid}`, 'orders')
        setTimeout(() => fetchOrders(true), 1000)
      } else {
        showToast.error(response.message || 'Failed to cancel order', 'orders')
      }
    } catch (error) {
      const axiosError = error as { response?: { data?: { message?: string } } }
      const message = axiosError.response?.data?.message || 'Failed to cancel order'
      showToast.error(message, 'orders')
    }
  }

  const handleCancelAllOrders = async () => {
    try {
      const response = await tradingApi.cancelAllOrders()
      if (response.status === 'success') {
        showToast.success(response.message || 'All orders cancelled', 'orders')
        // Delay refresh to allow broker to process cancellations
        setTimeout(() => fetchOrders(true), 2000)
      } else if (response.status === 'info') {
        showToast.info(response.message || 'No open orders to cancel', 'orders')
      } else {
        showToast.error(response.message || 'Failed to cancel all orders', 'orders')
      }
    } catch (error) {
      const axiosError = error as { response?: { data?: { message?: string } } }
      const message = axiosError.response?.data?.message || 'Failed to cancel all orders'
      showToast.error(message, 'orders')
    }
  }

  const openModifyDialog = async (order: Order) => {
    setModifyingOrder(order)
    setModifyForm({
      quantity: order.quantity,
      price: order.price,
      trigger_price: order.trigger_price,
      pricetype: order.pricetype,
      product: order.product,
    })
    setQuotes(null)
    setModifyDialogOpen(true)

    // Fetch quotes for the symbol
    if (apiKey) {
      setIsLoadingQuotes(true)
      try {
        const response = await tradingApi.getQuotes(apiKey, order.symbol, order.exchange)
        if (response.status === 'success' && response.data) {
          setQuotes(response.data)
        }
      } catch {
        // Silently fail - quotes are optional for order modification
      } finally {
        setIsLoadingQuotes(false)
      }
    }
  }

  const handleModifyOrder = async () => {
    if (!modifyingOrder) return

    const pt = modifyForm.pricetype
    const sendsPrice = pt === 'LIMIT' || pt === 'SL'
    const sendsTrigger = pt === 'SL' || pt === 'SL-M'

    try {
      const response = await tradingApi.modifyOrder(modifyingOrder.orderid, {
        symbol: modifyingOrder.symbol,
        exchange: modifyingOrder.exchange,
        action: modifyingOrder.action,
        product: modifyingOrder.product,
        pricetype: pt,
        quantity: modifyForm.quantity,
        ...(sendsPrice && { price: modifyForm.price }),
        ...(sendsTrigger && { trigger_price: modifyForm.trigger_price }),
      })
      if (response.status === 'success') {
        showToast.success(`Order modified: ${modifyingOrder.orderid}`, 'orders')
        setModifyDialogOpen(false)
        setTimeout(() => fetchOrders(true), 1000)
      } else {
        showToast.error(response.message || 'Failed to modify order', 'orders')
      }
    } catch (error) {
      const axiosError = error as { response?: { data?: { message?: string } } }
      const message = axiosError.response?.data?.message || 'Failed to modify order'
      showToast.error(message, 'orders')
    }
  }

  const exportToCSV = () => {
    if (sortedAndFilteredOrders.length === 0) {
      showToast.error('No data to export', 'system')
      return
    }

    try {
      const headers = [
        'Symbol',
        'Exchange',
        'Action',
        'Qty',
        'Price',
        'Trigger',
        'Type',
        ...(isCrypto ? [] : ['Product']),
        'Order ID',
        'Status',
        'Time',
      ]
      const rows = sortedAndFilteredOrders.map((o) => [
        sanitizeCSV(o.symbol),
        sanitizeCSV(o.exchange),
        sanitizeCSV(o.action),
        sanitizeCSV(o.quantity),
        sanitizeCSV(o.price),
        sanitizeCSV(o.trigger_price),
        sanitizeCSV(o.pricetype),
        ...(isCrypto ? [] : [sanitizeCSV(o.product)]),
        sanitizeCSV(o.orderid),
        sanitizeCSV(o.order_status),
        sanitizeCSV(o.timestamp),
      ])

      const csv = [headers, ...rows].map((row) => row.join(',')).join('\n')
      const blob = new Blob([csv], { type: 'text/csv' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const filename = `orderbook_${new Date().toISOString().split('T')[0]}.csv`
      a.download = filename
      a.click()
      URL.revokeObjectURL(url)
      showToast.success(`Downloaded ${filename}`, 'clipboard')
    } catch {
      showToast.error('Failed to export CSV', 'system')
    }
  }

  const openOrders = orders.filter((o) => isWorkingOrder(o.order_status))

  const FilterChip = ({ status, label }: { status: string; label: string }) => (
    <Button
      variant={statusFilter.includes(status) ? 'default' : 'outline'}
      size="sm"
      className={cn(
        'rounded-full',
        statusFilter.includes(status) && 'bg-primary hover:bg-primary/90'
      )}
      onClick={() => toggleStatusFilter(status)}
    >
      {label}
    </Button>
  )

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Order Book</h1>
        <p className="text-muted-foreground">View and manage your orders</p>
      </div>

      <Tabs defaultValue="orders" className="space-y-6">
        <TabsList className="h-10">
          <TabsTrigger value="orders" className="min-w-[110px] text-sm">
            Orders
          </TabsTrigger>
          <TabsTrigger value="gtt" className="min-w-[110px] text-sm">
            GTT
          </TabsTrigger>
        </TabsList>

        <TabsContent value="orders" className="space-y-6">
          {/* Orders tab toolbar */}
          <div className="flex items-center justify-end gap-2 flex-wrap">
            {/* Settings Button */}
            <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
              <DialogTrigger asChild>
                <Button
                  variant={hasActiveFilters ? 'default' : 'outline'}
                  size="sm"
                  className="relative"
                >
                  <Settings2 className="h-4 w-4 mr-2" />
                  Filters
                  {hasActiveFilters && (
                    <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-destructive rounded-full" />
                  )}
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-md">
                <DialogHeader>
                  <DialogTitle>Order Filters</DialogTitle>
                  <DialogDescription>Filter orders by status</DialogDescription>
                </DialogHeader>

                <div className="space-y-6 py-4">
                  {/* Order Status */}
                  <div className="space-y-3">
                    <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Order Status
                    </Label>
                    <div className="flex flex-wrap gap-2">
                      <FilterChip status="complete" label="Complete" />
                      <FilterChip status="open" label="Open" />
                      <FilterChip status="trigger pending" label="Trigger Pending" />
                      <FilterChip status="rejected" label="Rejected" />
                      <FilterChip status="cancelled" label="Cancelled" />
                    </div>
                  </div>
                </div>

                <DialogFooter>
                  <Button variant="ghost" onClick={clearFilters}>
                    Clear All
                  </Button>
                  <Button onClick={() => setSettingsOpen(false)}>Done</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Button
              variant="outline"
              size="sm"
              onClick={() => fetchOrders(true)}
              disabled={isRefreshing}
            >
              <RefreshCw className={cn('h-4 w-4 mr-2', isRefreshing && 'animate-spin')} />
              Refresh
            </Button>
            <Button variant="outline" size="sm" onClick={exportToCSV}>
              <Download className="h-4 w-4 mr-2" />
              Export
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="destructive" size="sm" disabled={openOrders.length === 0}>
                  <X className="h-4 w-4 mr-2" />
                  Cancel All
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Cancel All Orders?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will cancel all {openOrders.length} open orders. This action cannot be
                    undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep Orders</AlertDialogCancel>
                  <AlertDialogAction onClick={handleCancelAllOrders}>Cancel All</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>

          {/* Active Filters Bar */}
          {hasActiveFilters && (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm text-muted-foreground">Active Filters:</span>
              {statusFilter.map((status) => (
                <Badge
                  key={status}
                  variant="secondary"
                  className="bg-primary/10 text-primary border-primary/30"
                >
                  {status}
                </Badge>
              ))}
              <Button
                variant="outline"
                size="sm"
                className="text-destructive border-destructive/50 hover:bg-destructive/10"
                onClick={clearFilters}
              >
                Clear All
              </Button>
            </div>
          )}

          {/* Stats Cards */}
          <div className="grid gap-4 md:grid-cols-5">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Buy Orders</CardDescription>
                <CardTitle className="text-2xl text-buy">{stats?.total_buy_orders ?? 0}</CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Sell Orders</CardDescription>
                <CardTitle className="text-2xl text-sell">
                  {stats?.total_sell_orders ?? 0}
                </CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Completed</CardDescription>
                <CardTitle className="text-2xl">{stats?.total_completed_orders ?? 0}</CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Open</CardDescription>
                <CardTitle className="text-2xl text-primary">
                  {stats?.total_open_orders ?? 0}
                </CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Rejected</CardDescription>
                <CardTitle className="text-2xl text-destructive">
                  {stats?.total_rejected_orders ?? 0}
                </CardTitle>
              </CardHeader>
            </Card>
          </div>

          {/* Orders, split into instrument-category sections */}
          {isLoading ? (
            <Card>
              <CardContent className="py-12 flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin" />
              </CardContent>
            </Card>
          ) : error ? (
            <Card>
              <CardContent className="py-12 text-center text-muted-foreground">{error}</CardContent>
            </Card>
          ) : sortedAndFilteredOrders.length === 0 ? (
            <Card>
              <CardContent className="py-0">
                {hasActiveFilters ? (
                  <EmptyState
                    icon={FilterX}
                    title="No orders match your filters"
                    description="Try adjusting or clearing your filters to see results."
                    action={
                      <Button variant="ghost" size="sm" onClick={clearFilters}>
                        Clear Filters
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    icon={ClipboardList}
                    title="No orders today"
                    description="Orders you place will display here."
                  />
                )}
              </CardContent>
            </Card>
          ) : (
            categoryKeys.map((categoryKey) => {
              const categoryOrders = ordersByCategory[categoryKey as keyof typeof ordersByCategory]
              const categoryDateGroups = groupByDate(categoryOrders)

              return (
                <CategorySection
                  key={categoryKey}
                  title={categoryKey}
                  count={categoryOrders.length}
                >
                  <div>
                    {/* Column labels -- plain text, not a table header; sort toggles stay but
                        lose the grid-cell look Groww's own order list doesn't have. */}
                    <div className="hidden sm:flex items-center gap-4 px-1 pb-2 text-xs font-medium text-muted-foreground border-b">
                      <button
                        type="button"
                        className="flex-1 flex items-center gap-1 text-left hover:text-foreground"
                        onClick={() => requestSort('symbol')}
                      >
                        Symbol
                        {sortConfig.key === 'symbol' &&
                          (sortConfig.direction === 'asc' ? (
                            <ArrowUp className="size-3" />
                          ) : (
                            <ArrowDown className="size-3" />
                          ))}
                      </button>
                      <button
                        type="button"
                        className="w-24 flex items-center justify-end gap-1 text-right hover:text-foreground"
                        onClick={() => requestSort('price')}
                      >
                        Qty / Price
                        {sortConfig.key === 'price' &&
                          (sortConfig.direction === 'asc' ? (
                            <ArrowUp className="size-3" />
                          ) : (
                            <ArrowDown className="size-3" />
                          ))}
                      </button>
                      <button
                        type="button"
                        className="w-32 flex items-center justify-end gap-1 text-right hover:text-foreground"
                        onClick={() => requestSort('order_status')}
                      >
                        Status / Time
                        {(sortConfig.key === 'order_status' || sortConfig.key === 'timestamp') &&
                          (sortConfig.direction === 'asc' ? (
                            <ArrowUp className="size-3" />
                          ) : (
                            <ArrowDown className="size-3" />
                          ))}
                      </button>
                      <div className="w-16" />
                    </div>

                    {categoryDateGroups.map((group) => (
                      <div key={group.label}>
                        <div className="px-1 pt-4 pb-1 text-xs font-medium text-muted-foreground">
                          {group.label}
                        </div>
                        <div className="divide-y divide-border">
                          {group.items.map((order, index) => {
                            // A status this page has no style for keeps its own
                            // words; it is never shown as "open" when it is not.
                            const status = statusConfig[normaliseOrderStatus(order.order_status)] ?? {
                              ...statusConfig.open,
                              label: String(order.order_status ?? ''),
                            }
                            const canCancel = isWorkingOrder(order.order_status)
                            const meta = [
                              order.pricetype,
                              !isCrypto ? order.product : null,
                              order.exchange,
                              order.trigger_price
                                ? `Trigger ${formatCurrency(order.trigger_price)}`
                                : null,
                              order.orderid,
                            ]
                              .filter(Boolean)
                              .join(' · ')

                            return (
                              <div
                                key={`${order.orderid}-${index}`}
                                data-order-row
                                className="flex items-center gap-4 py-3 px-1 hover:bg-muted/30 transition-colors"
                              >
                                <div className="flex-1 min-w-0">
                                  <div className="font-medium truncate">
                                    <ChartSymbolLink
                                      symbol={order.symbol}
                                      exchange={order.exchange}
                                    />
                                  </div>
                                  <div className="text-xs text-muted-foreground truncate">
                                    <span
                                      className={cn(
                                        'font-medium',
                                        order.action === 'BUY' ? 'text-buy' : 'text-sell'
                                      )}
                                    >
                                      {order.action === 'BUY' ? 'Buy' : 'Sell'}
                                    </span>{' '}
                                    &middot; {meta}
                                  </div>
                                </div>
                                <div className="w-24 text-right shrink-0">
                                  <div className="font-mono text-sm">{order.quantity}</div>
                                  <div className="font-mono text-xs text-muted-foreground">
                                    {formatCurrency(order.price)}
                                  </div>
                                </div>
                                <div className="w-32 shrink-0 text-right space-y-0.5">
                                  <div className="flex items-center justify-end">
                                    <StatusDot color={status.color} label={status.label} />
                                  </div>
                                  <div className="text-xs text-muted-foreground">
                                    {formatTime(order.timestamp)}
                                  </div>
                                </div>
                                <div className="w-16 flex items-center justify-end gap-0.5 shrink-0">
                                  {canCancel && (
                                    <>
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-8 w-8 text-primary hover:text-primary"
                                        onClick={() => openModifyDialog(order)}
                                        aria-label={`Modify order for ${order.symbol}`}
                                      >
                                        <Pencil className="h-4 w-4" />
                                      </Button>
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-8 w-8 text-destructive hover:text-destructive hover:bg-destructive/10"
                                        onClick={() => handleCancelOrder(order.orderid)}
                                        aria-label={`Cancel order ${order.orderid}`}
                                      >
                                        <X className="h-4 w-4" />
                                      </Button>
                                    </>
                                  )}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </CategorySection>
              )
            })
          )}
        </TabsContent>

        <TabsContent value="gtt" className="space-y-6">
          <GttTab />
        </TabsContent>
      </Tabs>

      {/* Modify Order Dialog */}
      <Dialog open={modifyDialogOpen} onOpenChange={setModifyDialogOpen}>
        <DialogContent className="sm:max-w-[550px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              <span>Modify Order</span>
              <Badge
                variant={modifyingOrder?.action === 'BUY' ? 'default' : 'destructive'}
                className={modifyingOrder?.action === 'BUY' ? 'bg-buy' : ''}
              >
                {modifyingOrder?.action}
              </Badge>
            </DialogTitle>
            <DialogDescription className="sr-only">Modify order details</DialogDescription>
          </DialogHeader>

          {/* Symbol and Order Info */}
          <div className="rounded-lg border p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-lg font-semibold">{modifyingOrder?.symbol}</div>
                <div className="text-sm text-muted-foreground">{modifyingOrder?.exchange}</div>
              </div>
              <div className="text-right">
                <div className="text-xs text-muted-foreground">Order ID</div>
                <div className="font-mono text-sm">{modifyingOrder?.orderid}</div>
              </div>
            </div>
            <div className="flex items-center gap-3 pt-2 border-t">
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Type:</span>
                <Badge variant="secondary" className="text-xs">
                  {modifyForm.pricetype}
                </Badge>
              </div>
              {!isCrypto && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">Product:</span>
                  <Badge variant="outline" className="text-xs">
                    {modifyForm.product}
                  </Badge>
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Qty:</span>
                <span className="font-mono text-sm font-medium">{modifyForm.quantity}</span>
              </div>
            </div>
          </div>

          {/* Market Quotes Section */}
          <div className="rounded-lg border bg-muted/50 p-4">
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm font-medium">Market Data</span>
              {isLoadingQuotes && <Loader2 className="h-4 w-4 animate-spin" />}
            </div>
            {quotes ? (
              <div className="grid grid-cols-4 gap-4 text-sm">
                <div>
                  <div className="text-muted-foreground text-xs">LTP</div>
                  <div className="font-mono font-semibold">{formatCurrency(quotes.ltp)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">Bid</div>
                  <div className="font-mono text-buy">{formatCurrency(quotes.bid)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">Ask</div>
                  <div className="font-mono text-sell">{formatCurrency(quotes.ask)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">Prev Close</div>
                  <div className="font-mono">{formatCurrency(quotes.prev_close)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">Open</div>
                  <div className="font-mono">{formatCurrency(quotes.open)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">High</div>
                  <div className="font-mono text-success">{formatCurrency(quotes.high)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">Low</div>
                  <div className="font-mono text-destructive">{formatCurrency(quotes.low)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground text-xs">Volume</div>
                  <div className="font-mono">{quotes.volume.toLocaleString('en-IN')}</div>
                </div>
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">
                {isLoadingQuotes ? 'Loading quotes...' : 'Quotes not available'}
              </div>
            )}
          </div>

          {/* Editable Fields - Based on Order Type */}
          <div className="grid gap-4 py-2">
            {/* Quantity field - shown for all modifiable order types (LIMIT, SL, SL-M) */}
            {modifyForm.pricetype !== 'MARKET' && (
              <div className="grid grid-cols-4 items-center gap-4">
                <Label htmlFor="quantity" className="text-right">
                  Quantity
                </Label>
                <Input
                  id="quantity"
                  type="number"
                  step={isCrypto ? 'any' : '1'}
                  min="0"
                  value={modifyForm.quantity}
                  onChange={(e) => {
                    const raw = e.target.value
                    const parsed = isCrypto ? parseFloat(raw) : parseInt(raw, 10)
                    setModifyForm({ ...modifyForm, quantity: Number.isFinite(parsed) ? parsed : 0 })
                  }}
                  className="col-span-3"
                />
              </div>
            )}
            {/* Price field - shown for LIMIT and SL orders */}
            {(modifyForm.pricetype === 'LIMIT' || modifyForm.pricetype === 'SL') && (
              <div className="grid grid-cols-4 items-center gap-4">
                <Label htmlFor="price" className="text-right">
                  Price
                </Label>
                <Input
                  id="price"
                  type="number"
                  step="0.05"
                  value={modifyForm.price}
                  onChange={(e) =>
                    setModifyForm({ ...modifyForm, price: parseFloat(e.target.value) || 0 })
                  }
                  className="col-span-3"
                />
              </div>
            )}
            {/* Trigger Price field - shown for SL and SL-M orders */}
            {(modifyForm.pricetype === 'SL' || modifyForm.pricetype === 'SL-M') && (
              <div className="grid grid-cols-4 items-center gap-4">
                <Label htmlFor="trigger_price" className="text-right">
                  Trigger Price
                </Label>
                <Input
                  id="trigger_price"
                  type="number"
                  step="0.05"
                  value={modifyForm.trigger_price}
                  onChange={(e) =>
                    setModifyForm({ ...modifyForm, trigger_price: parseFloat(e.target.value) || 0 })
                  }
                  className="col-span-3"
                />
              </div>
            )}
            {/* Info for MARKET orders */}
            {modifyForm.pricetype === 'MARKET' && (
              <div className="text-sm text-muted-foreground text-center py-2">
                Market orders cannot be modified. Cancel and place a new order.
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModifyDialogOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleModifyOrder}>Modify Order</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
