# Контракт `fedManual` и сверки Kepler / FE (2.3.15 · V04, V19, V22)

В 2.3.16 расчёт учитывает однозначность сопоставления получателя раздачи. См. [Привязка Kepler и FE](data-safety.md#привязка-kepler-и-fe).

## 1. Явный признак подтверждённого веса раздачи группы (`fedManual`, V19)

Для отличия доказанного оператором ручного ввода/подтверждения массы раздачи конкретной группы от простого расхождения чисел ведомости и оценочной доли замеса Kepler в `intake.data` вводится необязательное логическое поле:

- **Поле**: `fedManual: true` (`bool`) в документах `kind == 'intake'`.
- **Инвариант с `fedEstimated`**:
  - При автоподстановке оценочной раздачи из Kepler сохраняется `fedEstimated: true` (и `fedEstimatedNote`), `fedManual` отсутствует.
  - При ручном вводе или явном подтверждении массы раздачи группы оператором в формах «Суточная ведомость» / «Одна группа» снимается `fedEstimated` и записывается `fedManual: true`.
  - Если в записи одновременно присутствует `fedEstimated: true`, масса считается оценочной (`fedManual` игнорируется).

### Правило расчёта в `app/static/core.js` и `app/srv/kepler_fe.py`

Масса `row.fed` из ведомости принимается как ручная поправка (`manual = true`, `fix.kind = 'manual'`), если:
1. `fed > 0`, и при наличии суточного плана группы `plan > 0` масса лежит в допустимом коридоре `60–140 %` плана (`plan * 3 - 1e-6 <= fed * 5 <= plan * 7 + 1e-6`);
2. Выполняется одно из двух условий:
   - **Явное подтверждение группы (`V19`)**: `(rec.suspect || rec.estimatedDelivery)` (в Python: `self.suspect or self.estimated`) и `row.fedManual === true` и `!row.fedEstimated`. Это покрывает многогрупповой замес с исправной общей загрузкой (`kind == 'ok'`, например `5000 / 4100 кг`), где доля второй группы оценена (`est: true`, `900 кг`), а оператор подтвердил фактические `1050 кг`.
   - **Прежнее правило для подозрительного замеса**: `rec.suspect` (`kind` в `('load', 'unknown', 'check')`) и отличие `abs(fed - keplerKg) * 50 > keplerKg + 1e-6` (`> 2 %`). При `row.fedEstimated === true` FE по-прежнему блокируется причиной «Вес раздачи группы оценочный».

Без `fedManual: true` простое отличие `row.fed` от оценки при `kind == 'ok'` **не** считается подтверждённым вводом: расчёт сохраняет оценку Kepler (`fix.kind = 'est'`) и блокирует FE с причиной «Вес раздачи группы оценочный».

---

## 2. Поддержка в смежных серверных модулях (вне файлов пакета FE/Kepler)

Лист `DairyPlan` в `app/srv/excel_io.py` уже передаёт полный словарь `r['data']` в `kepler_fe.delivery_weights(...)`, поэтому паритет FE и расхода СВ между UI и листом `DairyPlan` Excel работает сразу. Для полной граничной валидации, слияния правок двух устройств и round-trip импорта листа «Потребление» рекомендуется добавить минимальную поддержку в трёх местах:

1. **`app/srv/validator.py`** (`validate_record`, ветка `elif kind == 'intake':`, рядом с `fedEstimated`):
   ```python
   fm = data.get('fedManual')
   if fm is not None and not isinstance(fm, bool):
       raise state.HttpError('Поле fedManual должно быть логическим', 422)
   ```

2. **`app/srv/merge.py`** (`FIELD_GROUPS['intake']`):
   Включить `'fedManual'` в связанную группу полей раздачи, чтобы признак переносился атомарно вместе с `fed` и `fedEstimated`:
   ```python
   ('fed', 'fedManual', 'fedEstimated', 'fedEstimatedNote'),
   ```

3. **`app/srv/excel_io.py`** (скрытая мета `meta` строки листа «Потребление» для round-trip XLSX):
   - При экспорте (`read_source`):
     ```python
     if d.get('fedManual') and not d.get('fedEstimated'):
         meta['fm'] = 1
     ```
   - При импорте (`import_xlsx`):
     - если `fed_unchanged` истинно и `not d.get('fedEstimated')` и `(meta.get('fm') or (not meta and prev_d.get('fedManual')))`: выставлять `d['fedManual'] = True`;
     - если `not fed_unchanged` и `imp_fed is not None and imp_fed > 0` (массу изменили вручную в книге): выставлять `d['fedManual'] = True`.

---

## 3. Классификация складов и лимиты идентификаторов Kepler (V22)

- Единое регулярное выражение склада в `app/static/core.js`, `app/srv/kepler.py` и `app/srv/kepler_fe.py`:
  `склад|(?:^|[\s.,()\-–_/·])(?:зерно|комбикорм|шрот|премикс)(?:$|[\s.,()\-–_/·])` (без учёта регистра).
- В строгом режиме (`buildKeplerDayData` в `core.js` и `build_kepler_day_data(..., strict=True)` в `kepler.py`) идентификаторы `gid` длиннее 40 символов и `pid` длиннее 80 символов отклоняются **до** обрезки с явной причиной ошибки (согласовано с лимитами `validator._validate_kepler_day_data`).
