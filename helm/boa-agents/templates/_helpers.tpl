{{/*
Most helpers take a context dict: (dict "root" $ "c" .Values.<component>)
*/}}

{{- define "boa.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Resource (and service DNS) name of a component. */}}
{{- define "boa.name" -}}
{{- printf "%s%s" .root.Values.namePrefix .c.name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "boa.selectorLabels" -}}
app.kubernetes.io/name: {{ .c.name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
{{- end -}}

{{- define "boa.labels" -}}
helm.sh/chart: {{ include "boa.chart" .root }}
{{ include "boa.selectorLabels" . }}
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
app.kubernetes.io/part-of: bank-of-asgard
{{- with .root.Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{- define "boa.image" -}}
{{- printf "%s:%s" .c.image.repository (.c.image.tag | default .root.Chart.AppVersion) -}}
{{- end -}}

{{/* Name of the Secret loaded with envFrom (built from OpenBao or created by hand); empty for none. */}}
{{- define "boa.secretName" -}}
{{- .c.secretName | default "" -}}
{{- end -}}

{{/* In-cluster base URL of a component's service. */}}
{{- define "boa.serviceUrl" -}}
{{- printf "http://%s.%s.svc.cluster.local:%v" (include "boa.name" .) .root.Release.Namespace .c.service.port -}}
{{- end -}}

{{/*
Container env from a dict of chart-managed vars merged with the component's `env` map
(the map wins). One list entry per key, sorted, so there are never duplicate names.
Call with (dict "base" $dict "c" .Values.<component>).
*/}}
{{- define "boa.env" -}}
{{- $env := mergeOverwrite (deepCopy .base) (.c.env | default dict) -}}
{{- range $k, $v := $env }}
- name: {{ $k }}
  value: {{ $v | toString | quote }}
{{- end }}
{{- end -}}

{{/* Pod annotations: the component's podAnnotations plus any `extra` (e.g. checksums). */}}
{{- define "boa.podAnnotations" -}}
{{- $ann := deepCopy (.c.podAnnotations | default dict) -}}
{{- with .extra -}}
{{- $ann = mergeOverwrite $ann . -}}
{{- end -}}
{{- with $ann -}}
{{- toYaml . -}}
{{- end -}}
{{- end -}}

{{- define "boa.podSpecCommon" -}}
automountServiceAccountToken: false
{{- with .root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
securityContext:
  {{- toYaml .root.Values.podSecurityContext | nindent 2 }}
{{- with .c.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .c.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .c.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}
