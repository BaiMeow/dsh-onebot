{{- define "dsh-onebot.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dsh-onebot.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "dsh-onebot.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dsh-onebot.labels" -}}
helm.sh/chart: {{ include "dsh-onebot.chart" . }}
{{ include "dsh-onebot.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "dsh-onebot.selectorLabels" -}}
app.kubernetes.io/name: {{ include "dsh-onebot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "dsh-onebot.dshHomeClaim" -}}
{{- if .Values.persistence.dshHome.existingClaim -}}
{{ .Values.persistence.dshHome.existingClaim }}
{{- else -}}
{{ include "dsh-onebot.fullname" . }}-dsh-home
{{- end -}}
{{- end -}}

{{- define "dsh-onebot.workspaceClaim" -}}
{{- if .Values.persistence.workspace.existingClaim -}}
{{ .Values.persistence.workspace.existingClaim }}
{{- else -}}
{{ include "dsh-onebot.fullname" . }}-workspace
{{- end -}}
{{- end -}}

{{- define "dsh-onebot.overlayName" -}}
{{ include "dsh-onebot.fullname" . }}-overlay
{{- end -}}

{{- define "dsh-onebot.secretName" -}}
{{ include "dsh-onebot.fullname" . }}-secrets
{{- end -}}

{{- define "dsh-onebot.overlay" -}}
- insert:
    - id: onebot
      name: '@local/dsh-onebot'
      config:
{{ toYaml .Values.onebot.config | indent 8 }}
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: {{ .Values.dsh.model.provider | quote }}
    model: {{ .Values.dsh.model.name | quote }}
    reasoningEffort: {{ .Values.dsh.model.reasoningEffort | quote }}
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: {{ .Values.dsh.model.apiKeyEnv | quote }}
{{- if .Values.dsh.model.baseURL }}
    baseURL: {{ .Values.dsh.model.baseURL | quote }}
{{- end }}
{{- end -}}
