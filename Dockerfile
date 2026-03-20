FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py config.json ./
COPY server/ server/
COPY monitor/ monitor/
COPY scanner/ scanner/

ENV PYTHONUNBUFFERED=1

CMD ["python", "main.py"]
