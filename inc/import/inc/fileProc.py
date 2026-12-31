#!/usr/bin/env python3
# -*- coding: utf-8 -*-
from __future__ import print_function

import argparse
import csv
import io
import json
import math
import os
import re
import sys
from decimal import Decimal, InvalidOperation
from itertools import groupby
from operator import itemgetter


# Custom functions only need to parse a file into:
# {"points": [{"index": 0, "value": "0"}, ...], "explicitIndex": true}
# Register the function in FILE_PARSERS. The built-in completion step handles
# missing indices and converts the point list into WaveDrom wave/data fields.
WAVE_SYMBOLS = set("01xzpnPNhHlLuUdD.|=23456789")
DATA_SYMBOLS = set("=23456789")
DIGITAL_WAVE_SYMBOLS = WAVE_SYMBOLS.difference(DATA_SYMBOLS)
_session_file_bytes = None


class FileProcError(Exception):
    pass


def _positive_int(value, name, default_value):
    if value is None:
        return default_value
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        raise FileProcError("%s must be an integer" % name)
    if parsed < 0:
        raise FileProcError("%s must not be negative" % name)
    return parsed


def _read_text(file_path, options):
    encoding = str(options.get("encoding") or "utf-8-sig")
    try:
        if _session_file_bytes is not None:
            key = os.path.normcase(os.path.realpath(file_path))
            if key not in _session_file_bytes:
                with open(file_path, "rb") as handle:
                    _session_file_bytes[key] = handle.read()
            return _session_file_bytes[key].decode(encoding)
        with io.open(file_path, "r", encoding=encoding, newline="") as handle:
            return handle.read()
    except (IOError, OSError, UnicodeError) as error:
        raise FileProcError("cannot read source file: %s" % error)


_SPACED_COMPLEX = re.compile(r"\([+\-0-9.eE\s]*[iIjJ]\s*\)")


def _split_whitespace(line):
    # Keep a parenthesized complex sample together, including after an index.
    if "(" in line:
        line = _SPACED_COMPLEX.sub(lambda match: "".join(match.group().split()), line)
    return line.split()


def _split_line(line, delimiter):
    if delimiter in ("comma", "csv", ","):
        return next(csv.reader([line], delimiter=","))
    if delimiter in ("tab", "tsv", "\\t", "\t"):
        return next(csv.reader([line], delimiter="\t"))
    if delimiter in ("space", "whitespace"):
        return _split_whitespace(line)
    if delimiter not in ("", "auto", None):
        delimiter_text = str(delimiter)
        if len(delimiter_text) != 1:
            raise FileProcError("delimiter must be auto, comma, tab, whitespace, or one character")
        return next(csv.reader([line], delimiter=delimiter_text))
    if "\t" in line:
        return next(csv.reader([line], delimiter="\t"))
    if "," in line:
        return next(csv.reader([line], delimiter=","))
    return _split_whitespace(line)


def _data_rows(text, options):
    delimiter = options.get("delimiter", "auto")
    prefixes = options.get("commentPrefixes", ["#", "//"])
    if not isinstance(prefixes, list):
        raise FileProcError("commentPrefixes must be an array")
    prefixes = tuple(str(item) for item in prefixes if str(item))
    skip_rows = _positive_int(options.get("skipRows"), "skipRows", 0)
    found = False
    skipped = 0
    # Avoid holding millions of split strings and column lists alongside
    # the points. Retain splitlines semantics for less common separators.
    lines = (text.splitlines() if re.search(r"[\v\f\x1c-\x1e\x85\u2028\u2029]", text)
             else io.StringIO(text, newline=None))
    for line_number, raw_line in enumerate(lines, 1):
        line = raw_line.strip()
        if not line or line.startswith(prefixes):
            continue
        if skipped < skip_rows:
            skipped += 1
            continue
        try:
            columns = [value.strip() for value in _split_line(raw_line.rstrip("\r\n"), delimiter)]
        except (csv.Error, StopIteration) as error:
            raise FileProcError("line %d cannot be parsed: %s" % (line_number, error))
        if not columns or (len(columns) == 1 and columns[0] == ""):
            continue
        if len(columns) > 4:
            raise FileProcError(
                "line %d has more than four columns; quote delimiters inside data values"
                % line_number
            )
        found = True
        yield line_number, columns
    if not found:
        raise FileProcError("source file contains no data rows")


def _parse_index(value, line_number):
    text = str(value).strip()
    if not re.match(r"^\+?\d+$", text):
        raise FileProcError("line %d has an invalid sequence number: %s" % (line_number, text))
    index = int(text, 10)
    if index < 0:
        raise FileProcError("line %d sequence number must not be negative" % line_number)
    return index


def _normalize_value(value, options):
    raw = str(value).strip()
    if options.get("npyData") and raw == "x":
        return "x", ""
    value_table = options.get("tbl")
    if value_table is not None:
        if not isinstance(value_table, dict):
            raise FileProcError("tbl must be an object")
        if raw in value_table:
            keyword = value_table[raw]
            if not isinstance(keyword, str):
                raise FileProcError("tbl values must be strings")
            return "=", raw + ":" + keyword
    state_map = options.get("stateMap", {})
    if not isinstance(state_map, dict):
        raise FileProcError("stateMap must be an object")
    mapped = str(state_map.get(raw, raw))
    if mapped == "":
        return "x", ""
    if mapped.lower() == "unknown":
        mapped = "x"
    elif mapped.lower() in ("high", "true"):
        mapped = "1"
    elif mapped.lower() in ("low", "false"):
        mapped = "0"
    elif mapped in ("X", "Z"):
        mapped = mapped.lower()

    value_mode = str(options.get("valueMode") or "auto").lower()
    # In a numeric file a literal 2..9 is a sample, not an unlabelled
    # WaveDrom colour. Explicit waveform mode and mapped symbols stay literal.
    if value_mode == "data" or (
        value_mode == "auto" and len(mapped) == 1 and mapped in "23456789"
        and (raw not in state_map or options.get("arrayElement"))
    ):
        return "=", mapped
    if len(mapped) == 1 and mapped in WAVE_SYMBOLS:
        return mapped, ""
    if value_mode == "wave":
        raise FileProcError("unsupported WaveDrom symbol: %s" % mapped)
    if value_mode != "auto":
        raise FileProcError("valueMode must be auto, wave, or data")
    return "=", mapped


def _boolean_option(options, name):
    if name not in options:
        return None
    value = options.get(name)
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in ("true", "1", "yes", "on"):
        return True
    if text in ("false", "0", "no", "off"):
        return False
    raise FileProcError("%s must be true or false" % name)


def _component_pair(real_value, imag_value):
    real_text = str(real_value).strip()
    imag_text = str(imag_value).strip()
    if real_text.startswith("(") or real_text.startswith("["):
        real_text = real_text[1:].strip()
    if imag_text.endswith(")") or imag_text.endswith("]"):
        imag_text = imag_text[:-1].strip()
    return {"real": real_text, "imag": imag_text}


def _value_from_columns(columns, line_number):
    if len(columns) == 1:
        return columns[0]
    if len(columns) == 2:
        return _component_pair(columns[0], columns[1])
    joined = "".join(columns)
    if "j" in joined.lower() or "i" in joined.lower():
        return joined
    raise FileProcError(
        "line %d has too many data columns; complex data needs I/Q columns or a+bj"
        % line_number
    )


def parse_index_data(file_path, options=None, stream_arrays=False):
    opts = dict(options or {})
    rows = _data_rows(_read_text(file_path, opts), opts)
    max_columns = _positive_int(opts.get("maxColumns"), "maxColumns", 10000000)
    if max_columns < 1:
        raise FileProcError("maxColumns must be at least 1")
    forced_has_index = _boolean_option(opts, "hasIndex")
    if forced_has_index is None:
        rows = list(rows)
        if len(rows) > max_columns:
            raise FileProcError("source file exceeds maxColumns")
        column_counts = set(len(columns) for _, columns in rows)
        has_single_column = 1 in column_counts
        has_index_column = any(count >= 2 for count in column_counts)
        if has_single_column and has_index_column:
            raise FileProcError("single-column and indexed rows cannot be mixed")
    else:
        has_index_column = forced_has_index

    allow_arrays = forced_has_index is True and opts.get("groupRepeatedSequence") is True
    records = _index_records(rows, max_columns, has_index_column, allow_arrays)
    if allow_arrays and stream_arrays:
        return {"indexedRows": records, "explicitIndex": True}
    points = []
    repeated_index = False
    for index, value, line_number in records:
        if points and points[-1]["index"] == index:
            repeated_index = True
        points.append({"index": index, "value": value, "lineNumber": line_number})
    return {
        "points": points,
        "explicitIndex": has_index_column,
        "sourceRowCount": len(points),
        "repeatedIndex": repeated_index
    }


def _index_records(rows, max_columns, has_index_column, allow_arrays):
    previous_index, previous_token = -1, None
    for ordinal, (line_number, columns) in enumerate(rows):
        if ordinal >= max_columns:
            raise FileProcError("source file exceeds maxColumns")
        if has_index_column:
            token = columns[0]
            index = previous_index if token == previous_token else _parse_index(token, line_number)
            if index >= max_columns:
                raise FileProcError(
                    "line %d sequence number exceeds maxColumns" % line_number
                )
            if index < previous_index or (index == previous_index and not allow_arrays):
                raise FileProcError(
                    "line %d: sequence number %d must be %s %d"
                    % (line_number, index, "at least" if allow_arrays else "greater than", previous_index)
                )
            previous_index, previous_token = index, token
            if len(columns) < 2:
                raise FileProcError(
                    "line %d needs a data column after the sequence number" % line_number
                )
            value = columns[1] if len(columns) == 2 else _value_from_columns(columns[1:], line_number)
        else:
            index = ordinal
            value = _value_from_columns(columns, line_number)
        yield index, value, line_number


def parse_csv_index_data(file_path, options=None, stream_arrays=False):
    opts = dict(options or {})
    opts["delimiter"] = "comma"
    return parse_index_data(file_path, opts, stream_arrays)


def parse_tsv_index_data(file_path, options=None, stream_arrays=False):
    opts = dict(options or {})
    opts["delimiter"] = "tab"
    return parse_index_data(file_path, opts, stream_arrays)


def parse_single_column(file_path, options=None):
    opts = dict(options or {})
    if _boolean_option(opts, "hasIndex"):
        raise FileProcError("parse_single_column cannot be used when the file contains a sequence column")
    opts["hasIndex"] = False
    return parse_index_data(file_path, opts)


def _table_delimiter(header_line, options):
    delimiter = options.get("delimiter", "auto")
    if delimiter not in ("", "auto", None):
        return delimiter
    if "\t" in header_line:
        return "tab"
    if "," in header_line:
        return "comma"
    return "whitespace"


def _filter_number(value):
    try:
        number = Decimal(str(value).strip())
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() else None


def _filter_operand(value):
    text = str(value).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        if text[0] == '"':
            try:
                return str(json.loads(text))
            except (TypeError, ValueError):
                raise FileProcError("filter contains an invalid quoted value")
        return text[1:-1].replace("\\'", "'").replace("\\\\", "\\")
    return text


def _compile_filter_condition(expression, source):
    text = str(expression or "").strip()
    if not text:
        return []
    groups = []
    for raw_group in text.split("||"):
        if not raw_group.strip():
            raise FileProcError("filter for %s contains an empty OR condition" % source)
        clauses = []
        for raw_clause in raw_group.split("&&"):
            clause = raw_clause.strip()
            if not clause:
                raise FileProcError("filter for %s contains an empty AND condition" % source)
            match = re.match(r"^(==|!=|>=|<=|>|<|=)?\s*(.*)$", clause, re.S)
            operator = match.group(1) or "=="
            raw_operand = match.group(2).strip()
            if not raw_operand:
                raise FileProcError("filter for %s is missing a comparison value" % source)
            operand = _filter_operand(raw_operand)
            operand_number = _filter_number(operand)
            if operator in (">", ">=", "<", "<=") and operand_number is None:
                raise FileProcError(
                    "filter for %s requires a numeric value after %s" % (source, operator)
                )
            clauses.append((operator, operand, operand_number))
        groups.append(clauses)
    return groups


def _filter_clause_matches(value, clause):
    operator, operand, operand_number = clause
    value_text = str(value).strip()
    value_number = _filter_number(value_text)
    if operator in ("=", "==", "!="):
        if value_number is not None and operand_number is not None:
            matched = value_number == operand_number
        else:
            matched = value_text == operand
        return not matched if operator == "!=" else matched
    if value_number is None:
        return False
    if operator == ">":
        return value_number > operand_number
    if operator == ">=":
        return value_number >= operand_number
    if operator == "<":
        return value_number < operand_number
    return value_number <= operand_number


def _filter_condition_matches(value, groups):
    return any(all(_filter_clause_matches(value, clause) for clause in group)
               for group in groups)


def parse_table_data(file_path, options=None):
    """Parse a header-based table into independently completed signals."""
    opts = dict(options or {})
    text = _read_text(file_path, opts)
    lines = text.splitlines()
    header_row = _positive_int(opts.get("headerRow"), "headerRow", 1)
    if header_row < 1:
        raise FileProcError("headerRow must be at least 1")
    if header_row > len(lines):
        raise FileProcError(
            "header row %d exceeds the file's %d lines" % (header_row, len(lines))
        )

    raw_header = lines[header_row - 1]
    if not raw_header.strip():
        raise FileProcError("header row %d is empty" % header_row)
    delimiter = _table_delimiter(raw_header, opts)
    try:
        headers = [str(value).strip() for value in _split_line(raw_header, delimiter)]
    except (csv.Error, StopIteration) as error:
        raise FileProcError("header row %d cannot be parsed: %s" % (header_row, error))
    if not headers or (len(headers) == 1 and headers[0] == ""):
        raise FileProcError("header row %d contains no signal names" % header_row)
    max_signals = _positive_int(opts.get("maxSignals"), "maxSignals", 4096)
    if max_signals < 1:
        raise FileProcError("maxSignals must be at least 1")
    if len(headers) > max_signals:
        raise FileProcError("table contains more than %d signals" % max_signals)

    seen_headers = set()
    for column_index, header in enumerate(headers, 1):
        if not header:
            raise FileProcError("header column %d has an empty signal name" % column_index)
        if header in seen_headers:
            raise FileProcError("header signal name is duplicated: %s" % header)
        seen_headers.add(header)

    index_column = str(opts.get("indexColumn") or "").strip()
    index_column_index = None
    if index_column:
        if index_column not in seen_headers:
            raise FileProcError("selected table index column is missing: %s" % index_column)
        index_column_index = headers.index(index_column)

    raw_column_rules = opts.get("columns")
    selected_columns = []
    filter_columns = []
    if raw_column_rules is None:
        selected_columns = [
            {"source": header, "name": header, "index": index}
            for index, header in enumerate(headers)
            if header != index_column
        ]
    else:
        if not isinstance(raw_column_rules, list):
            raise FileProcError("columns must be an array")
        header_indexes = dict((header, index) for index, header in enumerate(headers))
        seen_sources = set()
        seen_names = set()
        for rule_index, raw_rule in enumerate(raw_column_rules):
            if not isinstance(raw_rule, dict):
                raise FileProcError("columns[%d] must be an object" % rule_index)
            source = str(raw_rule.get("source") or "").strip()
            if not source:
                raise FileProcError("columns[%d].source is required" % rule_index)
            if source in seen_sources:
                raise FileProcError("columns contains duplicate source: %s" % source)
            seen_sources.add(source)
            if source not in header_indexes:
                raise FileProcError("selected table column is missing: %s" % source)
            condition = str(raw_rule.get("filter") or "").strip()
            if condition:
                filter_columns.append({
                    "source": source,
                    "index": header_indexes[source],
                    "condition": condition,
                    "compiled": _compile_filter_condition(condition, source)
                })
            if source == index_column:
                continue
            if not bool(raw_rule.get("enabled", True)):
                continue
            name = str(raw_rule.get("name") or source).strip()
            if not name:
                raise FileProcError("columns[%d].name is required" % rule_index)
            if name in seen_names:
                raise FileProcError("selected table signal name is duplicated: %s" % name)
            seen_names.add(name)
            selected_columns.append({
                "source": source,
                "name": name,
                "index": header_indexes[source]
            })
    if not selected_columns:
        raise FileProcError(
            "select at least one waveform signal column besides the index column"
        )

    prefixes = opts.get("commentPrefixes", ["#", "//"])
    if not isinstance(prefixes, list):
        raise FileProcError("commentPrefixes must be an array")
    prefixes = [str(item) for item in prefixes if str(item)]
    max_columns = _positive_int(opts.get("maxColumns"), "maxColumns", 10000000)
    if max_columns < 1:
        raise FileProcError("maxColumns must be at least 1")

    signal_points = [[] for _ in selected_columns]
    configured_value_mode = str(opts.get("valueMode") or "auto").lower()
    signal_value_modes = [configured_value_mode for _ in selected_columns]
    data_row_index = 0
    source_data_row_count = 0
    filtered_out_row_count = 0
    previous_explicit_index = -1
    for line_number, raw_line in enumerate(lines[header_row:], header_row + 1):
        stripped = raw_line.strip()
        if not stripped or any(stripped.startswith(prefix) for prefix in prefixes):
            continue
        try:
            columns = [str(value).strip() for value in _split_line(raw_line, delimiter)]
        except (csv.Error, StopIteration) as error:
            raise FileProcError("line %d cannot be parsed: %s" % (line_number, error))
        if len(columns) > len(headers):
            raise FileProcError(
                "line %d has %d columns but the header has %d"
                % (line_number, len(columns), len(headers))
            )
        columns.extend([""] * (len(headers) - len(columns)))
        source_data_row_count += 1
        explicit_index = None
        if index_column_index is not None:
            explicit_index = _parse_index(columns[index_column_index], line_number)
            if explicit_index >= max_columns:
                raise FileProcError("line %d sequence number exceeds maxColumns" % line_number)
            if explicit_index <= previous_explicit_index:
                raise FileProcError(
                    "line %d sequence number must be greater than %d"
                    % (line_number, previous_explicit_index)
                )
            previous_explicit_index = explicit_index
        for selected_index, selected in enumerate(selected_columns):
            if signal_value_modes[selected_index] != "auto":
                continue
            wave_symbol, _ = _normalize_value(columns[selected["index"]], opts)
            if wave_symbol not in DIGITAL_WAVE_SYMBOLS:
                signal_value_modes[selected_index] = "data"
        if any(not _filter_condition_matches(columns[item["index"]], item["compiled"])
               for item in filter_columns):
            filtered_out_row_count += 1
            continue
        if data_row_index >= max_columns:
            raise FileProcError("filtered table exceeds maxColumns")
        point_index = explicit_index if explicit_index is not None else data_row_index
        for selected_index, selected in enumerate(selected_columns):
            value = columns[selected["index"]]
            signal_points[selected_index].append({
                "index": point_index,
                "value": value,
                "lineNumber": line_number
            })
        data_row_index += 1

    if data_row_index == 0:
        if filter_columns and source_data_row_count:
            raise FileProcError("table contains no data rows matching the column filters")
        raise FileProcError("table contains no data rows after header row %d" % header_row)
    signals = []
    for index, selected in enumerate(selected_columns):
        signal = {
            "name": selected["name"],
            "sourceName": selected["source"],
            "points": signal_points[index],
            "explicitIndex": index_column_index is not None,
            "sourceRowCount": data_row_index,
            "fillGap": ".",
            "valueMode": signal_value_modes[index]
        }
        if index_column_index is None:
            # Rows without an explicit index are densely reindexed after filtering.
            # Their length is the retained row count, not the source table length.
            signal["targetLength"] = data_row_index
        signals.append(signal)
    return {
        "tableDetected": True,
        "headerRow": header_row,
        "delimiter": delimiter,
        "indexColumn": index_column,
        "sourceHeaders": headers,
        "sourceRowCount": data_row_index,
        "unfilteredRowCount": source_data_row_count,
        "filteredOutRowCount": filtered_out_row_count,
        "signals": signals
    }


def _validated_points(parsed_signal, options):
    if not isinstance(parsed_signal, dict):
        raise FileProcError("file parser must return an object")
    points = parsed_signal.get("points")
    if not isinstance(points, list) or not points:
        raise FileProcError("file parser must return a non-empty points array")
    max_columns = _positive_int(options.get("maxColumns"), "maxColumns", 10000000)
    if max_columns < 1:
        raise FileProcError("maxColumns must be at least 1")
    if len(points) > max_columns:
        raise FileProcError("parsed signal exceeds maxColumns")

    normalized = []
    previous_index = -1
    for point_number, point in enumerate(points, 1):
        if not isinstance(point, dict):
            raise FileProcError("parsed point %d must be an object" % point_number)
        index = point.get("index")
        if isinstance(index, bool) or not isinstance(index, int) or index < 0:
            raise FileProcError("parsed point %d has an invalid index" % point_number)
        if index >= max_columns:
            raise FileProcError("parsed point %d exceeds maxColumns" % point_number)
        if index <= previous_index:
            raise FileProcError(
                "parsed point %d index must be greater than %d"
                % (point_number, previous_index)
            )
        previous_index = index
        value = point.get("value", "")
        if isinstance(value, str) and "value" in point:
            normalized.append(point)
            continue
        if isinstance(value, dict):
            if "real" not in value or "imag" not in value:
                raise FileProcError(
                    "parsed point %d complex value needs real and imag fields" % point_number
                )
            value = {
                "real": str(value.get("real", "")).strip(),
                "imag": str(value.get("imag", "")).strip()
            }
        else:
            value = str(value)
        normalized.append({
            "index": index,
            "value": value,
            "lineNumber": point.get("lineNumber")
        })
    return normalized


_NUMBER_TEXT = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
_PAIR_PATTERN = re.compile(
    r"^\s*[\(\[]\s*(%s)\s*[,;]\s*(%s)\s*[\)\]]\s*$"
    % (_NUMBER_TEXT, _NUMBER_TEXT)
)


def _numeric_sample(value):
    """Use JSON numbers where they round-trip, text for exact bus samples."""
    text = str(value).strip()
    number = float(text)
    if not math.isfinite(number):
        raise OverflowError("non-finite number")
    if abs(number) >= 2 ** 53:
        return text.lstrip("+")
    # Check long decimals and the subnormal range, including underflow to 0.
    if len(text) > 15 or (abs(number) < 1e-307 and "e" in text.lower()):
        if Decimal(text) != Decimal(repr(number)):
            return text.lstrip("+")
    return int(number) if number.is_integer() else number


def _normalized_number_text(value):
    try:
        return str(_numeric_sample(value))
    except OverflowError:
        raise FileProcError("complex component must be finite: %s" % value)
    except (TypeError, ValueError, InvalidOperation):
        raise FileProcError("complex component is not numeric: %s" % value)


def _complex_components(value, npy_data=False):
    if isinstance(value, dict):
        def component(key):
            raw = value.get(key, "")
            return "x" if npy_data and raw == "x" else _normalized_number_text(raw)
        return (component("real"), component("imag"))
    raw = str(value).strip()
    # Plain scalar channels do not need pair matching or whitespace normalization.
    if not raw or raw[-1] not in "iIjJ)]":
        return None
    pair_match = _PAIR_PATTERN.match(raw)
    if pair_match:
        return (
            _normalized_number_text(pair_match.group(1)),
            _normalized_number_text(pair_match.group(2))
        )
    if raw.startswith("(") and raw.endswith(")"):
        raw = raw[1:-1]
    normalized = re.sub(r"\s+", "", raw)
    normalized = normalized.replace("I", "j").replace("i", "j").replace("J", "j")
    if (
        not normalized.endswith("j")
        or re.match(r"^[0-9+\-.eEj]+$", normalized) is None
    ):
        return None
    try:
        complex(normalized)
    except (TypeError, ValueError):
        raise FileProcError("invalid complex value: %s" % raw)
    # Split the source, not the rounded components of Python's complex().
    split = re.search(r"(?<=[0-9.])[+-]", normalized)
    real, imag = (normalized[:split.start()], normalized[split.start():-1]) if split else ("0", normalized[:-1])
    if imag in ("", "+", "-"):
        imag += "1"
    return (_normalized_number_text(real), _normalized_number_text(imag))


def _complete_scalar_signal(parsed_signal, points, options):
    opts = options
    fill_leading = str(opts.get("fillLeading", opts.get("fillMissing", "x")) or "x")
    fill_gap = str(parsed_signal.get("fillGap", opts.get("fillGap") or ".") or ".")
    default_trailing = "x" if bool(parsed_signal.get("explicitIndex")) else fill_gap
    fill_trailing = str(
        parsed_signal.get("fillTrailing", opts.get("fillTrailing") or default_trailing)
        or default_trailing
    )
    if len(fill_leading) != 1 or fill_leading not in WAVE_SYMBOLS:
        raise FileProcError("fillLeading must be one WaveDrom symbol")
    if len(fill_gap) != 1 or fill_gap not in WAVE_SYMBOLS:
        raise FileProcError("fillGap must be one WaveDrom symbol")
    if len(fill_trailing) != 1 or fill_trailing not in WAVE_SYMBOLS:
        raise FileProcError("fillTrailing must be one WaveDrom symbol")

    wave_parts = []
    data_values = []
    include_data_values = True
    previous_wave_state = None

    def append_wave_state(wave_symbol, data_label=""):
        nonlocal previous_wave_state
        if wave_symbol == ".":
            wave_parts.append(wave_symbol)
            return
        if wave_symbol == "|":
            wave_parts.append(wave_symbol)
            previous_wave_state = None
            return

        wave_state = (wave_symbol, data_label)
        if previous_wave_state == wave_state:
            wave_parts.append(".")
            return

        wave_parts.append(wave_symbol)
        if wave_symbol in DATA_SYMBOLS and include_data_values:
            data_values.append(data_label)
        previous_wave_state = wave_state

    numeric_values = []
    all_numeric = True
    previous_raw = None
    for point in points:
        if numeric_values and point["value"] == previous_raw:
            numeric_values.append(numeric_values[-1])
            continue
        previous_raw = point["value"]
        try:
            if opts.get("npyData") and re.match(r"^[+-]?\d+$", str(point["value"])) and abs(int(point["value"])) > 9007199254740991:
                raise ValueError("retain large NPY integers as exact data labels")
            numeric_values.append(_numeric_sample(point["value"]))
        except (TypeError, ValueError, OverflowError, InvalidOperation):
            all_numeric = False
            numeric_values = []
            break

    compact_numeric_threshold = _positive_int(
        opts.get("compactNumericThreshold"),
        "compactNumericThreshold",
        2000
    )
    target_length = max(
        points[-1]["index"] + 1,
        int(parsed_signal.get("targetLength", opts.get("targetLength")) or 0)
    )
    if (opts.get("sparseIndexedData") and parsed_signal.get("explicitIndex")
            and fill_leading == "x" and fill_gap == "." and fill_trailing == "x"
            and target_length >= max(2000, compact_numeric_threshold)):
        indices, values = [], []
        has_data = False
        previous = None
        previous_raw = None
        for i, point in enumerate(points):
            if point["value"] == previous_raw:
                continue
            previous_raw = point["value"]
            token, label = _normalize_value(point["value"], opts)
            token = token.lower()
            if token not in DATA_SYMBOLS and token not in "01xz":
                break
            value = numeric_values[i] if all_numeric else (label if token in DATA_SYMBOLS else token)
            has_data = has_data or token in DATA_SYMBOLS
            state = (token, value)
            if state != previous:
                indices.append(point["index"])
                values.append(value)
                previous = state
        else:
            if target_length > points[-1]["index"] + 1 and previous != ("x", "x"):
                indices.append(points[-1]["index"] + 1)
                values.append("x")
            missing_columns = target_length - len(points)
            if len(indices) * 8 <= target_length or missing_columns >= max(2000, compact_numeric_threshold):
                return {
                    "wave": "", "data": [], "pointCount": len(points),
                    "firstIndex": points[0]["index"], "lastIndex": points[-1]["index"],
                    "explicitIndex": True, "sampleKind": "bus",
                    "changePoints": {"sampleStep": 1, "totalSamples": target_length,
                                     "indices": indices, "values": values},
                    "sparseImport": {"data": has_data, "numeric": all_numeric}
                }
    include_data_values = not (
        all_numeric
        and bool(opts.get("compactNumericData"))
        and len(points) >= max(1, compact_numeric_threshold)
    )

    samples = []
    cursor = 0
    has_previous_value = False
    previous_numeric_value = None
    for point_number, point in enumerate(points):
        index = point["index"]
        while cursor < index:
            fill_symbol = fill_gap if has_previous_value else fill_leading
            append_wave_state(fill_symbol)
            if all_numeric:
                samples.append(
                    previous_numeric_value
                    if has_previous_value and fill_symbol == "."
                    else None
                )
            cursor += 1
        wave_symbol, data_label = _normalize_value(point["value"], opts)
        append_wave_state(wave_symbol, data_label)
        if all_numeric:
            previous_numeric_value = numeric_values[point_number]
            samples.append(previous_numeric_value)
        cursor = index + 1
        has_previous_value = True

    while cursor < target_length:
        append_wave_state(fill_trailing)
        if all_numeric:
            samples.append(previous_numeric_value if fill_trailing == "." else None)
        cursor += 1

    if not any(value != "" for value in data_values):
        data_values = []
    result = {
        "wave": "".join(wave_parts),
        "data": data_values,
        "pointCount": len(points),
        "firstIndex": points[0]["index"],
        "lastIndex": points[-1]["index"],
        "explicitIndex": bool(parsed_signal.get("explicitIndex"))
    }
    if all_numeric:
        numeric_states = set(value for value in numeric_values)
        result["samples"] = samples
        value_mode = str(opts.get("valueMode") or "auto").lower()
        if value_mode == "data":
            all_integer = all(float(value).is_integer() for value in numeric_values)
            result["sampleKind"] = (
                "bus" if all_integer and len(numeric_states) <= 16 else "analog"
            )
        else:
            result["sampleKind"] = (
                "digital" if numeric_states.issubset(set([0, 1])) else "analog"
            )
    else:
        symbols_only = not data_values and all(
            len(str(point["value"])) == 1
            and str(point["value"]) in WAVE_SYMBOLS
            for point in points
        )
        result["sampleKind"] = "digital" if symbols_only else "bus"
    return result


def _complete_indexed_array(parsed_signal, options):
    # Store each timestamp once, not a point dictionary per element. Only
    # materialize the channel currently going through scalar/IQ completion.
    records = parsed_signal.get("indexedRows")
    if records is None:
        records = ((p["index"], p["value"], p.get("lineNumber")) for p in parsed_signal["points"])
    indices = []
    elements = None
    for index, group in groupby(records, itemgetter(0)):
        block = list(group)
        size = len(block)
        if elements is None:
            elements = [[] for _ in range(size)]
        elif size != len(elements):
            raise FileProcError(
                "line %d: sequence %d has %d array elements; expected %d (from sequence %d)"
                % (block[0][2], index, size, len(elements), indices[0])
            )
        indices.append(index)
        for column, record in zip(elements, block):
            column.append(record[1])

    component_base = dict(parsed_signal, repeatedIndex=False)
    component_base.pop("indexedRows", None)
    return _complete_columns(component_base, options, indices, elements)


def _compact_npy_channel(npy, values, indices, options, threshold):
    if values.dtype.kind != "c":
        result = npy.compact_signal(values, indices, options, threshold)
        if result is not None:
            result["complexDetected"] = False
        return result

    real = npy.compact_signal(values.real, indices, options, threshold, component=True)
    if real is None:
        return None
    imag = npy.compact_signal(values.imag, indices, options, threshold, component=True)
    return _combine_iq(real, imag) if imag is not None else None


def _complete_columns(component_base, options, indices, elements, npy=None):
    threshold = None
    if npy is not None and options.get("compactNumericData"):
        threshold = _positive_int(options.get("compactNumericThreshold"), "compactNumericThreshold", 2000)

    def channel(values, opts, force_complex=False):
        if threshold is not None and len(values) >= threshold:
            result = _compact_npy_channel(npy, values, indices, opts, threshold)
            if result is not None:
                return result
        if npy is not None:
            values = map(npy.scalar_value, values)
        parsed = dict(component_base, points=[
            {"index": index, "value": value} for index, value in zip(indices, values)
        ])
        return complete_previous_value(parsed, opts, force_complex)

    if len(elements) == 1:
        return channel(elements[0], options)
    complex_detected = bool(component_base.get("complexType")) or (not component_base.get("npyData") and any(
        _complex_components(value, options.get("npyData")) is not None
        for column in elements for value in column
    ))
    element_options = dict(options, arrayElement=True)
    completed = [
        channel(element, element_options, complex_detected)
        for element in elements
    ]
    return {
        "arrayElements": completed,
        "complexDetected": complex_detected,
        "pointCount": len(indices),
        "firstIndex": indices[0],
        "lastIndex": indices[-1],
        "explicitIndex": bool(component_base.get("explicitIndex"))
    }


def complete_previous_value(parsed_signal, options=None, force_complex=False):
    opts = dict(options or {})
    if parsed_signal.get("npyData"):
        opts["npyData"] = True
        opts["valueMode"] = "data"
    force_complex = force_complex or bool(parsed_signal.get("complexType"))
    if isinstance(parsed_signal, dict) and (parsed_signal.get("repeatedIndex") or "indexedRows" in parsed_signal):
        return _complete_indexed_array(parsed_signal, opts)
    points = _validated_points(parsed_signal, opts)
    detected_components = [] if force_complex else None
    npy_data = opts.get("npyData")
    for index, point in enumerate(points):
        components = _complex_components(point["value"], npy_data)
        if detected_components is None:
            if components is None:
                continue
            # A complex sample can occur after a real-only prefix.
            detected_components = [None] * index
        detected_components.append(components)

    if detected_components is None:
        result = _complete_scalar_signal(parsed_signal, points, opts)
        result["complexDetected"] = False
        return result

    real_points = []
    imag_points = []
    for point, components in zip(points, detected_components):
        if components is None:
            raw_value = str(point["value"]).strip()
            if len(raw_value) == 1 and raw_value in WAVE_SYMBOLS and not raw_value.isdigit():
                components = (raw_value, raw_value)
            else:
                components = (_normalized_number_text(raw_value), "0")
        common = {
            "index": point["index"],
            "lineNumber": point.get("lineNumber")
        }
        real_point = dict(common)
        real_point["value"] = components[0]
        imag_point = dict(common)
        imag_point["value"] = components[1]
        real_points.append(real_point)
        imag_points.append(imag_point)

    component_base = {
        "explicitIndex": bool(parsed_signal.get("explicitIndex"))
    }
    for key in ("targetLength", "fillGap", "fillTrailing"):
        if key in parsed_signal:
            component_base[key] = parsed_signal[key]
    component_options = dict(opts)
    component_options["valueMode"] = "data"
    real_result = _complete_scalar_signal(component_base, real_points, component_options)
    imag_result = _complete_scalar_signal(component_base, imag_points, component_options)
    return _combine_iq(real_result, imag_result)


def _combine_iq(real_result, imag_result):
    real_result["suffix"] = "_I"
    real_result["component"] = "I"
    imag_result["suffix"] = "_Q"
    imag_result["component"] = "Q"
    return {
        "complexDetected": True,
        "channels": [real_result, imag_result],
        "pointCount": real_result["pointCount"],
        "firstIndex": real_result["firstIndex"],
        "lastIndex": real_result["lastIndex"],
        "explicitIndex": real_result["explicitIndex"]
    }


def parse_npy_data(file_path, options=None):
    from npyProc import parse_npy
    try:
        return parse_npy(file_path, options or {})
    except ValueError as error:
        raise FileProcError(str(error))


def preview_npy_data(file_path, options=None):
    from npyProc import preview_npy
    try:
        return preview_npy(file_path, options or {})
    except ValueError as error:
        raise FileProcError(str(error))


FILE_PARSERS = {
    "parse_npy_data": parse_npy_data,
    "preview_npy_data": preview_npy_data,
    "parse_index_data": parse_index_data,
    "parse_csv_index_data": parse_csv_index_data,
    "parse_tsv_index_data": parse_tsv_index_data,
    "parse_single_column": parse_single_column,
    "parse_table_data": parse_table_data
}


def _normalized_path(value):
    return os.path.normcase(os.path.realpath(os.path.abspath(value)))


def _required_file_prefix(pattern):
    # Keep Python re authoritative. Only bucket a literal run after ^ when
    # no branch, flag or quantifier can make part of that prefix optional.
    text = pattern.pattern
    if "|" in text or pattern.flags & (re.I | re.M | re.X):
        return ""
    match = re.match(r"\^([\w -]+)", text)
    if not match or text[match.end():match.end() + 1] in ("?", "*", "{"):
        return ""
    return match.group(1)


def _search_python_regex(payload):
    if not isinstance(payload, dict):
        raise FileProcError("regex search input must be an object")
    raw_roots = payload.get("scanRoots")
    raw_rules = payload.get("rules")
    if not isinstance(raw_roots, list) or not isinstance(raw_rules, list):
        raise FileProcError("regex search requires scanRoots and rules arrays")
    try:
        max_visited = int(payload.get("maxVisitedFiles"))
        max_matches = int(payload.get("maxMatchesPerRule"))
    except (TypeError, ValueError):
        raise FileProcError("regex search limits must be integers")
    if max_visited < 1 or max_matches < 1:
        raise FileProcError("regex search limits must be positive")

    # Resolve each folder once for this scan, not once per expanded rule.
    resolved_paths = {}

    def search_folder(value):
        raw_path = str(value or "")
        if raw_path not in resolved_paths:
            resolved_paths[raw_path] = _normalized_path(raw_path)
        return resolved_paths[raw_path]

    matches = []
    shared = {}
    folders = {}
    for position, raw_rule in enumerate(raw_rules):
        if not isinstance(raw_rule, dict):
            raise FileProcError("regex search rule %d must be an object" % position)
        try:
            entry_index = int(raw_rule.get("entryIndex"))
        except (TypeError, ValueError):
            raise FileProcError("regex search rule %d has an invalid entryIndex" % position)
        search_path = search_folder(raw_rule.get("searchPath"))
        pattern_text = raw_rule.get("pattern")
        if not isinstance(pattern_text, str):
            raise FileProcError("regex search rule %d pattern must be a string" % position)
        key = (search_path, pattern_text)
        if key in shared:
            matches.append({"entryIndex": entry_index, "paths": shared[key]})
            continue
        try:
            pattern = re.compile(pattern_text)
        except re.error as error:
            raise FileProcError(
                "paths[%d].grepKeys is invalid Python re syntax: %s"
                % (entry_index, error)
            )
        paths = shared[key] = []
        matches.append({"entryIndex": entry_index, "paths": paths})
        prefix = _required_file_prefix(pattern)
        lengths = folders.setdefault(search_path, {})
        buckets = lengths.setdefault(len(prefix), {})
        buckets.setdefault(prefix, []).append((entry_index, pattern, paths))

    visited = 0
    for raw_root in raw_roots:
        scan_root = search_folder(raw_root)
        lengths = folders.get(scan_root, {})
        try:
            with os.scandir(scan_root) as directory_entries:
                for directory_entry in directory_entries:
                    if not directory_entry.is_file(follow_symlinks=False):
                        continue
                    file_name = directory_entry.name
                    source_path = directory_entry.path
                    visited += 1
                    if visited > max_visited:
                        raise FileProcError(
                            "search folders contain more than %d files" % max_visited
                        )
                    for length, buckets in lengths.items():
                        for index, pattern, paths in buckets.get(file_name[:length], ()):
                            if pattern.search(file_name) is None:
                                continue
                            if len(paths) >= max_matches:
                                raise FileProcError(
                                    "paths[%d] matched more than %d files"
                                    % (index, max_matches)
                                )
                            paths.append(source_path)
        except OSError as error:
            raise FileProcError("cannot search folder: %s" % error)

    return {
        "visitedFiles": visited,
        "matches": matches
    }


def _parse_args(argv):
    parser = argparse.ArgumentParser(description="VisualWaveDrom row waveform file parser")
    parser.add_argument(
        "--mode",
        choices=("parse", "regex-search", "session", "batch"),
        default="parse",
        help="operation mode"
    )
    parser.add_argument("--parser", help="registered file parser function name")
    parser.add_argument("--function", dest="legacy_parser", help=argparse.SUPPRESS)
    parser.add_argument("--file", help="source data file")
    parser.add_argument("--options-json", default="{}", help="parser options as JSON")
    return parser.parse_args(argv)


def _run_file_parser(parser_name, file_path, options):
    if not file_path:
        raise FileProcError("--file is required")
    if not parser_name:
        raise FileProcError("--parser is required")
    parser_function = FILE_PARSERS.get(parser_name)
    if parser_function is None:
        raise FileProcError(
            "unknown parser function %s; available functions: %s"
            % (parser_name, ", ".join(sorted(FILE_PARSERS.keys())))
        )
    if not isinstance(options, dict):
        raise FileProcError("options-json must contain an object")
    result = _parse_and_complete(parser_function, file_path, options)
    if not result.get("npyPreview"):
        result["parser"] = parser_name
        result["completion"] = "complete_previous_value"
    return result


def _parse_and_complete(parser_function, file_path, options):
    if parser_function is parse_npy_data:
        import npyProc
        try:
            with npyProc.open_columns(file_path, options) as (indices, elements, complex_type):
                base = {"explicitIndex": bool(options.get("hasIndex")),
                        "complexType": complex_type, "npyData": True}
                return _complete_columns(base, options, indices, elements, npyProc)
        except (ValueError, npyProc.ArrayLengthError) as error:
            raise FileProcError(str(error))
    if parser_function in (parse_index_data, parse_csv_index_data, parse_tsv_index_data):
        parsed_signal = parser_function(file_path, options, stream_arrays=True)
    else:
        parsed_signal = parser_function(file_path, options)
    if parsed_signal.get("npyPreview"):
        return parsed_signal
    if parsed_signal.get("tableDetected"):
        completed_signals = []
        complex_signal_names = []
        for table_signal in parsed_signal.get("signals", []):
            signal_name = str(table_signal.get("name") or "").strip()
            completion_options = dict(options)
            if table_signal.get("valueMode"):
                completion_options["valueMode"] = table_signal["valueMode"]
            completed = complete_previous_value(table_signal, completion_options)
            completed["name"] = signal_name
            completed_signals.append(completed)
            if completed.get("complexDetected"):
                complex_signal_names.append(signal_name)
        return {
            "tableDetected": True,
            "headerRow": parsed_signal.get("headerRow"),
            "pointCount": parsed_signal.get("sourceRowCount", 0),
            "unfilteredRowCount": parsed_signal.get("unfilteredRowCount", 0),
            "filteredOutRowCount": parsed_signal.get("filteredOutRowCount", 0),
            "complexDetected": bool(complex_signal_names),
            "complexSignalNames": complex_signal_names,
            "signals": completed_signals
        }
    return complete_previous_value(parsed_signal, options)


def _parse_batch_line(raw):
    # A worker reuses only the interpreter. File contents and array mappings
    # belong to this request and must not be cached across independent files.
    request = json.loads(raw.decode("utf-8"))
    result = _run_file_parser(request.get("parser"), request.get("file"), request.get("options", {}))
    return json.dumps({"ok": True, "result": result}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _run_parser_batch():
    for raw in sys.stdin.buffer:
        try:
            response = _parse_batch_line(raw)
        except Exception as error:
            response = json.dumps({"ok": False, "error": "fileProc: " + str(error)}).encode("ascii")
        sys.stdout.buffer.write(response)
        sys.stdout.buffer.write(b"\n")
        sys.stdout.buffer.flush()
        del response
    return 0


def _run_parser_session():
    from npyProc import shared_arrays, shared_array_loads
    global _session_file_bytes
    _session_file_bytes = {}
    last_key, last_result = None, None
    try:
        with shared_arrays():
            for raw in sys.stdin.buffer:
                try:
                    request = json.loads(raw.decode("utf-8"))
                    key = json.dumps(request, sort_keys=True, separators=(",", ":"))
                    cacheable = request.get("parser") in (
                        "parse_index_data", "parse_csv_index_data", "parse_tsv_index_data",
                        "parse_single_column", "parse_table_data", "parse_npy_data", "preview_npy_data")
                    if not cacheable or key != last_key:
                        result = _run_file_parser(request.get("parser"), request.get("file"), request.get("options", {}))
                        last_result = json.dumps(result, ensure_ascii=True, separators=(",", ":")).encode("ascii")
                        del result
                        last_key = key if cacheable else None
                    stats = json.dumps({"text": len(_session_file_bytes), "npy": shared_array_loads()}).encode("ascii")
                    sys.stdout.buffer.write(b'{"ok":true,"result":')
                    sys.stdout.buffer.write(last_result)
                    sys.stdout.buffer.write(b',"sourceLoads":')
                    sys.stdout.buffer.write(stats)
                    sys.stdout.buffer.write(b'}\n')
                except Exception as error:
                    response = json.dumps({"ok": False, "error": str(error)}, ensure_ascii=True) + "\n"
                    sys.stdout.buffer.write(response.encode("ascii"))
                sys.stdout.buffer.flush()
    finally:
        _session_file_bytes.clear()
        _session_file_bytes = None
    return 0


def main(argv=None):
    args = _parse_args(argv)
    if args.mode == "batch":
        return _run_parser_batch()
    if args.mode == "session":
        return _run_parser_session()
    if args.mode == "regex-search":
        try:
            # Service pipes carry UTF-8 JSON regardless of the Windows code page.
            payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        except (TypeError, ValueError) as error:
            raise FileProcError("regex search input is invalid JSON: %s" % error)
        result = _search_python_regex(payload)
    else:
        try:
            options = json.loads(args.options_json)
        except (TypeError, ValueError) as error:
            raise FileProcError("options-json is invalid: %s" % error)
        result = _run_file_parser(args.parser or args.legacy_parser, args.file, options)
    response = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    sys.stdout.buffer.write((response + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except FileProcError as error:
        sys.stderr.buffer.write(("fileProc: %s\n" % error).encode("utf-8", "replace"))
        sys.exit(2)
    except Exception as error:
        sys.stderr.buffer.write(("fileProc: unexpected error: %s\n" % error).encode("utf-8", "replace"))
        sys.exit(3)
