import openpyxl
import os
import sys
import json
import re


def is_blue_font_color(font):
    """
    엑셀 셀의 글자색이 파란색 계열(표준 RGB 및 엑셀 테마 파란색 모두 포함)인지 판별합니다.
    """
    if not font or not font.color:
        return False

    color = font.color
    c_type = getattr(color, "type", None)

    # 1) 엑셀 테마 색상(Theme Color): 기본 Office 테마 기준 4(강조1 파랑), 8(강조5 파랑), 10(하이퍼링크 파랑)
    if c_type == "theme":
        theme_idx = getattr(color, "theme", None)
        if theme_idx in (4, 8, 10):
            return True

    # 2) 직접 지정된 RGB 색상 검사
    rgb_val = getattr(color, "rgb", None)
    if rgb_val:
        rgb_str = str(rgb_val).strip().upper()
        # 대표 파란색 코드 빠른 일치
        if any(code in rgb_str for code in ("0070C0", "0000FF", "2563EB", "1E40AF", "3B82F6", "4472C4", "5B9BD5", "00B0F0")):
            return True
        # 일반 ARGB(8자리) 또는 RGB(6자리)에서 파랑 채널(B) 우세 판별
        hex_only = re.sub(r"[^0-9A-F]", "", rgb_str)
        if len(hex_only) == 8:
            hex_only = hex_only[2:]
        if len(hex_only) == 6:
            try:
                r = int(hex_only[0:2], 16)
                g = int(hex_only[2:4], 16)
                b = int(hex_only[4:6], 16)
                if b >= 140 and b > r + 40 and b >= g:
                    return True
            except ValueError:
                pass

    return False


def parse_option_field(field_str, idx):
    field_str = field_str.strip()
    if not field_str:
        return None

    m = re.match(r"^([^\[]+)\[(.*)\]$", field_str)
    if m:
        label = m.group(1).strip()
        opts_raw = m.group(2).strip()
    else:
        label = field_str
        opts_raw = ""

    # 항목명 뒤에 붙은 결합 구분자 힌트 추출 (예: "*높이[...]" 또는 "암길이[/...]")
    join_with_prev = None
    if label.startswith("*"):
        label = label[1:].strip()
        join_with_prev = "*"

    field_id = f"f_{idx}"
    is_support = "지주" in label
    is_photo = "사진" in label

    field_obj = {
        "id": field_id,
        "label": label,
        "isSupport": is_support,
        "isPhoto": is_photo
    }
    if join_with_prev:
        field_obj["joinWithPrev"] = join_with_prev

    if opts_raw:
        if opts_raw.startswith("숫자:") or opts_raw.startswith("숫자 :"):
            def_val = opts_raw.split(":", 1)[1].strip()
            field_obj["type"] = "number"
            field_obj["default"] = def_val
        elif opts_raw in ("직접입력", "텍스트", "문자"):
            field_obj["type"] = "text"
            field_obj["default"] = ""
        else:
            opts = [o.strip() for o in opts_raw.split(",") if o.strip()]
            def_val = opts[0] if opts else ""
            if def_val == "입력생략":
                def_val = "--"
            field_obj["type"] = "select"
            field_obj["options"] = opts
            field_obj["default"] = def_val
    else:
        field_obj["type"] = "text"
        field_obj["default"] = ""

    return field_obj


def find_target_worksheet(wb):
    if "시설물_조사옵션" in wb.sheetnames:
        return wb["시설물_조사옵션"]
    for sname in wb.sheetnames:
        if "조사옵션" in sname or "시설물" in sname:
            print(f"[안내] '시설물_조사옵션' 대신 '{sname}' 시트를 사용합니다.")
            return wb[sname]
    if len(wb.sheetnames) > 0:
        first_name = wb.sheetnames[0]
        print(f"[안내] '시설물_조사옵션' 시트를 찾지 못해 첫 번째 시트('{first_name}')를 사용합니다.")
        return wb[first_name]
    raise ValueError("엑셀 파일 안에 읽을 수 있는 시트가 없습니다.")


def convert_excel_to_config(excel_path, output_js_path):
    try:
        wb = openpyxl.load_workbook(excel_path, data_only=True)
    except PermissionError:
        print("\n[오류] 선택한 엑셀 파일이 현재 엑셀 프로그램에 열려 있어 읽을 수 없습니다.")
        print("       엑셀 창을 저장 후 닫고 다시 실행해 주세요.")
        sys.exit(1)
    except Exception as e:
        print(f"\n[오류] 엑셀 파일을 여는 중 문제가 발생했습니다: {e}")
        sys.exit(1)

    ws = find_target_worksheet(wb)
    facility_config = {}

    # 5행부터 데이터 행 스캔
    for r in range(5, ws.max_row + 1):
        cell_a = ws.cell(row=r, column=1)  # 시설물명
        cell_b = ws.cell(row=r, column=2)  # 감지레이어
        cell_c = ws.cell(row=r, column=3)  # 캐드레이어
        cell_d = ws.cell(row=r, column=4)  # 색상
        cell_e = ws.cell(row=r, column=5)  # 접두어

        name = cell_a.value
        if not name:
            continue
        name = str(name).strip()
        if not name or name in ("시설물명", "구분"):
            continue

        det_layer_str = str(cell_b.value or "").strip()
        det_layers = [l.strip() for l in det_layer_str.split(",") if l.strip()] if det_layer_str else []

        is_sub_attachable = is_blue_font_color(cell_b.font)

        cad_layer = str(cell_c.value or "").strip()
        if not cad_layer or cad_layer == "None":
            cad_layer = name + "_T"

        color_val = str(cell_d.value or "").strip()
        color_match = re.search(r"\d+", color_val)
        color_num = int(color_match.group()) if color_match else 7

        prefix = str(cell_e.value or "").strip() if cell_e.value is not None else ""
        if not prefix or prefix == "None":
            prefix = name

        fields = []
        field_idx = 1
        for col in range(6, ws.max_column + 1):
            cell_val = ws.cell(row=r, column=col).value
            if cell_val is not None:
                val_str = str(cell_val).strip()
                if val_str:
                    parsed_field = parse_option_field(val_str, field_idx)
                    if parsed_field:
                        fields.append(parsed_field)
                        field_idx += 1

        facility_config[name] = {
            "title": name,
            "layer": cad_layer,
            "color": color_num,
            "prefix": prefix,
            "detectionLayers": det_layers,
            "isSubAttachable": is_sub_attachable,
            "fields": fields
        }

    if not facility_config:
        print("\n[오류] 변환된 시설물 항목이 0개입니다. 엑셀 파일의 5행부터 시설물 데이터가 들어 있는지 확인해 주세요.")
        sys.exit(1)

    source_name = os.path.basename(excel_path)
    js_content = f"/**\n * 도로대장 시설물 조사 옵션 설정 (엑셀 자동 생성 — 원본: {source_name})\n */\n"
    js_content += "(function (global) {\n  'use strict';\n\n"
    js_content += "  global.FACILITY_CONFIG = " + json.dumps(facility_config, ensure_ascii=False, indent=2) + ";\n"
    js_content += "})(typeof window !== 'undefined' ? window : this);\n"

    tmp_path = output_js_path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(js_content)
    os.replace(tmp_path, output_js_path)

    print(f"[성공] 총 {len(facility_config)}종의 시설물 옵션이 변환되었습니다!")
    print(f"       저장 위치: {output_js_path}")


def choose_excel_file(default_dir, default_filename):
    # 1. 드래그 앤 드롭 또는 명령행 인자로 전달된 경우
    if len(sys.argv) > 1:
        arg_path = sys.argv[1].strip('"')
        if os.path.isfile(arg_path):
            return os.path.abspath(arg_path)
        print(f"[오류] 전달된 파일을 찾을 수 없습니다: {arg_path}")
        return None

    # 2. 윈도우 표준 파일 선택 창 띄우기 (사용자가 '취소'를 누르면 덮어쓰지 않고 안전 종료!)
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)

        initial_file = default_filename if os.path.isfile(os.path.join(default_dir, default_filename)) else ""
        file_path = filedialog.askopenfilename(
            title="변환할 도로대장 시설물 조사옵션 엑셀 파일을 선택해 주세요",
            initialdir=default_dir,
            initialfile=initial_file,
            filetypes=[("Excel 파일 (*.xlsx;*.xlsm)", "*.xlsx;*.xlsm"), ("모든 파일 (*.*)", "*.*")]
        )
        root.destroy()

        if file_path and os.path.isfile(file_path):
            return os.path.abspath(file_path)

        # 사용자가 명시적으로 창을 닫거나 [취소]를 누른 경우 기존 facility-config.js 보호!
        return None
    except Exception as e:
        print(f"[알림] 그래픽 파일 선택창을 열 수 없어 기본 파일을 확인합니다 ({e})")
        default_path = os.path.join(default_dir, default_filename)
        if os.path.isfile(default_path):
            return default_path
        return None


if __name__ == "__main__":
    script_dir = os.path.dirname(os.path.abspath(__file__))
    default_excel_name = "도로대장_시설물_조사옵션_템플릿.xlsx"
    out_js = os.path.join(script_dir, "facility-config.js")

    excel_path = choose_excel_file(script_dir, default_excel_name)
    if not excel_path:
        print("\n[취소] 파일 선택이 취소되어 기존 설정(facility-config.js)을 그대로 유지합니다.")
        sys.exit(2)

    print(f"[작업 시작] 선택한 엑셀 파일: {excel_path}")
    convert_excel_to_config(excel_path, out_js)
