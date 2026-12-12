<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useToast } from 'primevue/usetoast'
import dayjs from 'dayjs'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import { skeletonRows } from '@/composables/useTableSkeleton'
import { useTablePaginator } from '@/composables/useTablePaginator'
import { queryPositionResult } from '@/services/api/category'
import { readApiFailure } from '@/services/api/error'
import type { ViewArea } from '@/types/api'

const { t } = useI18n()
const { pageLinks, paginatorTemplate, pageReportTemplate } = useTablePaginator()
const toast = useToast()
const loading = ref(false)
const rows = ref<ViewArea[]>([])
const total = ref(0)
const page = ref(0)
const pageSize = ref(50)

function formatDate(value?: string | null) {
  if (!value) return ''
  const parsed = dayjs(value)
  return parsed.isValid() ? parsed.format('DD/MM/YYYY HH:mm:ss') : value
}

async function load() {
  loading.value = true
  try {
    const res = await queryPositionResult({
      page: page.value + 1,
      pageSize: pageSize.value,
    })
    rows.value = res.data?.items ?? []
    total.value = res.data?.totalCount ?? rows.value.length
    if (res.success === false) {
      toast.add({
        severity: 'warn',
        summary: res.message || t('position.loadError'),
        life: 2500,
        closable: false,
      })
    }
  } catch (err) {
    rows.value = []
    total.value = 0
    toast.add({
      severity: 'warn',
      summary: readApiFailure(err) || t('position.loadError'),
      life: 2500,
      closable: false,
    })
  } finally {
    loading.value = false
  }
}

function onPage(event: { page: number; rows: number }) {
  page.value = event.page
  pageSize.value = event.rows
  void load()
}

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="positions-page page-fill gap-3 overflow-hidden" :style="{ paddingBottom: 'var(--safe-bottom)' }">
    <div class="page-fill-panel table-wrap-fill rounded-2xl border border-line bg-white p-2 shadow-panel">
      <DataTable :value="loading ? skeletonRows : rows" :class="{ 'table-skeleton': loading }" striped-rows row-hover
        lazy paginator scrollable scroll-height="flex" :rows="pageSize" :total-records="total" :first="page * pageSize"
        data-key="id" :paginator-template="paginatorTemplate" :current-page-report-template="pageReportTemplate"
        :rowsPerPageOptions="[50, 100, 200]" :page-link-size="pageLinks" @page="onPage">
        <template #empty>
          <div class="table-empty flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-muted">
            <i class="pi pi-inbox text-[1.75rem]" />
            <p class="m-0 font-semibold text-ink">{{ t('position.emptyTitle') }}</p>
            <p class="m-0">{{ t('position.emptyHint') }}</p>
          </div>
        </template>
        <Column field="sno" :header="t('position.sno')" :header-style="{ 'padding': '0.5rem 0.75rem' }" />
        <Column field="wposition" :header="t('position.wposition')" :header-style="{ 'padding': '0.5rem 0.75rem' }" />
        <Column field="remark" :header="t('position.remark')" :header-style="{ 'padding': '0.5rem 0.75rem' }" />
        <Column :header="t('position.lastSyncAt')" :header-style="{ 'padding': '0.5rem 0.75rem' }">
          <template #body="{ data }">
            {{ formatDate(data.lastSyncAt) }}
          </template>
        </Column>
      </DataTable>
    </div>
  </div>
</template>
